// POST /org/repo/ask — semantic codebase Q&A (queued job, returns answer directly
// for small repos; the queue handles long-running indexing).

import { NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { db, embeddings, embeddingIndexes } from "@forge/db";
import { answerQuestion, embedQuery, embeddingProviderKey } from "@forge/ai";
import { repoGitDir, revParse } from "@forge/git";
import type { EmbeddedChunk } from "@forge/ai";
import { findVisibleRepo } from "@/server/authz";

export async function POST(req: Request, { params }: { params: Promise<{ org: string; repo: string }> }) {
  const { org, repo } = await params;
  const body = (await req.json().catch(() => ({}))) as { question?: string; branch?: string };
  const question = (body.question ?? "").trim();
  if (!question) return NextResponse.json({ error: "question required" }, { status: 400 });

  const r = await findVisibleRepo(org, repo);
  if (!r) return NextResponse.json({ error: "repo not found" }, { status: 404 });

  const branch = typeof body.branch === "string" ? body.branch : r.defaultBranch;
  if (!branch || branch.length > 255 || branch.startsWith("-") || branch.includes("\0")) {
    return NextResponse.json({ error: "invalid branch" }, { status: 400 });
  }
  const commitSha = await revParse(repoGitDir(r.orgSlug, r.name), `refs/heads/${branch}`);
  if (!commitSha) return NextResponse.json({ error: "branch not found" }, { status: 404 });

  const profile = (await db.select().from(embeddingIndexes)
    .where(and(eq(embeddingIndexes.repoId, r.repoId), eq(embeddingIndexes.branch, branch)))
    .limit(1))[0];
  const providerMatches = profile?.providerKey === embeddingProviderKey();
  if (!profile || profile.status !== "ready" || !providerMatches || profile.commitSha !== commitSha) {
    const status = profile?.status === "queued" || profile?.status === "indexing"
      ? profile.status
      : profile ? "stale" : "missing";
    return NextResponse.json({
      error: "the semantic index is not ready for this branch",
      status,
      needsReindex: status === "missing" || status === "stale",
    }, { status: 409 });
  }

  const chunks = await db
    .select()
    .from(embeddings)
    .where(and(eq(embeddings.repoId, r.repoId), eq(embeddings.branch, branch)));
  if ((profile.dimension === null && chunks.length > 0) ||
      (profile.dimension !== null && chunks.some((chunk) => chunk.embedding.length !== profile.dimension))) {
    return NextResponse.json({
      error: "the semantic index has inconsistent vector dimensions",
      status: "stale",
      needsReindex: true,
    }, { status: 409 });
  }

  try {
    const queryVector = chunks.length > 0 ? await embedQuery(question) : undefined;
    if (queryVector && queryVector.length !== profile.dimension) {
      return NextResponse.json({
        error: "the query provider dimension does not match this index",
        status: "stale",
        needsReindex: true,
      }, { status: 409 });
    }
    const answer = await answerQuestion(question, chunks as unknown as EmbeddedChunk[], queryVector);
    return NextResponse.json(answer);
  } catch (error) {
    console.error("[ask] query embedding failed:", error);
    return NextResponse.json({ error: "codebase answers are temporarily unavailable" }, { status: 503 });
  }
}
