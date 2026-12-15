// GET /org/repo/index — report semantic index freshness for a branch.
// POST /org/repo/index — enqueue a rebuild for a branch (write access only).

import { NextResponse } from "next/server";
import { and, eq, sql } from "drizzle-orm";
import { db, branches, embeddingIndexes, jobQueue } from "@forge/db";
import { parseQueuedJob } from "@forge/jobs";
import { embeddingProviderKey, embeddingProviderModel } from "@forge/ai";
import { repoGitDir, revParse } from "@forge/git";
import { canWriteRepo, findVisibleRepo, requireWritableRepo } from "@/server/authz";
import { currentUser } from "@/server/session";

type RouteParams = { params: Promise<{ org: string; repo: string }> };

function requestedBranch(value: string | null | undefined, fallback: string): string | null {
  const branch = value ?? fallback;
  if (!branch || branch.length > 255 || branch.startsWith("-") || branch.includes("\0")) return null;
  return branch;
}

function providerLabel(providerKey: string | null | undefined): string | null {
  if (!providerKey) return null;
  if (providerKey === "local-hash-v1") return "Local hashing";
  if (providerKey.startsWith("api-")) return "OpenAI-compatible API";
  return "Other provider";
}

export async function GET(req: Request, { params }: RouteParams) {
  const { org, repo } = await params;
  const visible = await findVisibleRepo(org, repo);
  if (!visible) return NextResponse.json({ error: "repo not found" }, { status: 404 });

  const branch = requestedBranch(new URL(req.url).searchParams.get("branch"), visible.defaultBranch);
  if (!branch) return NextResponse.json({ error: "invalid branch" }, { status: 400 });

  const gitDir = repoGitDir(org, repo);
  const currentCommitSha = await revParse(gitDir, `refs/heads/${branch}`);
  const profile = (await db.select().from(embeddingIndexes)
    .where(and(eq(embeddingIndexes.repoId, visible.repoId), eq(embeddingIndexes.branch, branch)))
    .limit(1))[0];
  const currentProvider = embeddingProviderKey();
  const providerMatches = profile?.providerKey === currentProvider;
  const commitMatches = Boolean(currentCommitSha && profile?.commitSha === currentCommitSha);

  let status: "missing" | "queued" | "indexing" | "ready" | "failed" | "stale" = profile?.status ?? "missing";
  if (profile?.status === "ready" && (!providerMatches || !commitMatches)) status = "stale";
  if (!currentCommitSha) status = "missing";

  const user = await currentUser();
  const canRebuild = Boolean(user && await canWriteRepo(visible.orgId, user.id));
  return NextResponse.json({
    branch,
    status,
    currentCommitSha,
    indexedCommitSha: profile?.commitSha ?? null,
    providerMatches,
    provider: providerLabel(profile?.providerKey),
    model: profile?.model ?? null,
    dimension: profile?.dimension ?? null,
    failureReason: status === "failed"
      ? "Check worker logs and embedding provider settings, then retry the index."
      : null,
    needsReindex: status === "missing" || status === "failed" || status === "stale",
    canRebuild,
  });
}

export async function POST(req: Request, { params }: RouteParams) {
  const { org, repo } = await params;
  const gate = await requireWritableRepo(org, repo);
  if (!gate.ok) return gate.response;

  const body = (await req.json().catch(() => ({}))) as { branch?: unknown };
  const branch = requestedBranch(typeof body.branch === "string" ? body.branch : undefined, gate.repo.defaultBranch);
  if (!branch) return NextResponse.json({ error: "invalid branch" }, { status: 400 });

  const gitDir = repoGitDir(gate.repo.orgSlug, gate.repo.name);
  const commitSha = await revParse(gitDir, `refs/heads/${branch}`);
  if (!commitSha) return NextResponse.json({ error: "branch not found" }, { status: 404 });

  const providerKey = embeddingProviderKey();
  const model = embeddingProviderModel();
  const result = await db.transaction(async (tx) => {
    // Serialize repeat clicks and competing rebuild requests for this ref.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${gate.repo.repoId}, hashtext(${"branch:" + branch}))`);
    const existing = (await tx.select({
      commitSha: embeddingIndexes.commitSha,
      providerKey: embeddingIndexes.providerKey,
      status: embeddingIndexes.status,
    }).from(embeddingIndexes)
      .where(and(eq(embeddingIndexes.repoId, gate.repo.repoId), eq(embeddingIndexes.branch, branch)))
      .limit(1))[0];

    if (existing?.commitSha === commitSha && existing.providerKey === providerKey) {
      if (existing.status === "queued" || existing.status === "indexing") {
        return { status: existing.status, jobId: null };
      }
    }

    await tx.insert(branches).values({
      repoId: gate.repo.repoId,
      name: branch,
      commitSha,
      isDefault: branch === gate.repo.defaultBranch,
      updatedAt: new Date(),
    }).onConflictDoUpdate({
      target: [branches.repoId, branches.name],
      set: { commitSha, updatedAt: new Date() },
    });

    const queued = parseQueuedJob("semantic_index", { repoId: gate.repo.repoId, branch, commitSha });
    const [job] = await tx.insert(jobQueue).values({
      queue: queued.queue,
      payload: queued.payload,
    }).returning({ id: jobQueue.id });
    if (!job) throw new Error("index rebuild could not be queued");

    await tx.insert(embeddingIndexes).values({
      repoId: gate.repo.repoId,
      branch,
      commitSha,
      providerKey,
      model,
      status: "queued",
      error: null,
      dimension: null,
      jobId: job.id,
      updatedAt: new Date(),
    }).onConflictDoUpdate({
      target: [embeddingIndexes.repoId, embeddingIndexes.branch],
      set: { commitSha, providerKey, model, status: "queued", error: null, dimension: null, jobId: job.id, updatedAt: new Date() },
    });
    return { status: "queued" as const, jobId: job.id };
  });

  return NextResponse.json({ ...result, branch }, { status: result.jobId ? 202 : 200 });
}
