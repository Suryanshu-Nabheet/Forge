// POST /api/[org]/[repo]/branches { action: "delete", branch, expectedSha }
// — compare-and-swap delete a branch. Protected branches are refused; write-gated.

import { NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { db, repositories, branches, activities, recordAudit } from "@forge/db";
import { repoGitDir, revParse } from "@forge/git";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { requireWritableRepo } from "@/server/authz";

const exec = promisify(execFile);

export async function POST(req: Request, { params }: { params: Promise<{ org: string; repo: string }> }) {
  const { org, repo } = await params;
  const gate = await requireWritableRepo(org, repo);
  if (!gate.ok) return gate.response;
  const r = gate.repo;
  const user = gate.user;

  const payload = await req.json().catch(() => null);
  const body = payload && typeof payload === "object" && !Array.isArray(payload)
    ? payload as { action?: unknown; branch?: unknown; expectedSha?: unknown }
    : {};
  const branch = typeof body.branch === "string" ? body.branch : "";
  if (body.action !== "delete" || !branch) {
    return NextResponse.json({ error: "action=delete and branch required" }, { status: 400 });
  }
  if (branch !== branch.trim()) {
    return NextResponse.json({ error: "invalid branch name" }, { status: 400 });
  }
  // argv-injection defense (mirrors the merge route)
  if (branch.startsWith("-") || branch.includes("..") || /[\r\n\0]/.test(branch)) {
    return NextResponse.json({ error: "invalid branch name" }, { status: 400 });
  }
  try {
    await exec("git", ["check-ref-format", `refs/heads/${branch}`]);
  } catch {
    return NextResponse.json({ error: "invalid branch name" }, { status: 400 });
  }

  const protectedList = (await db
    .select({ protectedBranches: repositories.protectedBranches })
    .from(repositories)
    .where(eq(repositories.id, r.repoId))
    .limit(1))[0]?.protectedBranches ?? ["main"];
  if (protectedList.includes(branch)) {
    return NextResponse.json({ error: "protected branches cannot be deleted" }, { status: 403 });
  }
  // The default branch is undeletable even if an owner emptied the
  // protection list (the UI already hides it; enforce server-side).
  if (branch === r.defaultBranch) {
    return NextResponse.json({ error: "the default branch cannot be deleted" }, { status: 403 });
  }

  const expectedSha = typeof body.expectedSha === "string" ? body.expectedSha.toLowerCase() : "";
  if (!/^(?:[a-f\d]{40}|[a-f\d]{64})$/i.test(expectedSha)) {
    return NextResponse.json({ error: "a full expected branch tip is required" }, { status: 400 });
  }

  const gitDir = repoGitDir(org, repo);
  // Existence via the exact ref: rev-parse resolves tags/shas too, and
  // update-ref -d exits 0 for a nonexistent branch whose name matches a
  // tag — "deleting" a tag name and orphaning the activity row.
  const ref = `refs/heads/${branch}`;
  const currentSha = await revParse(gitDir, ref);
  if (!currentSha) return NextResponse.json({ error: "branch not found" }, { status: 404 });
  if (currentSha !== expectedSha) {
    return NextResponse.json({
      error: "branch tip changed; review the latest commit and confirm deletion again",
      currentSha,
    }, { status: 409 });
  }

  try {
    // Git checks the old object ID atomically so a push between rev-parse
    // and this command cannot delete the newer tip.
    await exec("git", ["--git-dir", gitDir, "update-ref", "-d", ref, expectedSha]);
  } catch {
    const latestSha = await revParse(gitDir, ref);
    if (!latestSha) return NextResponse.json({ error: "branch not found" }, { status: 404 });
    if (latestSha !== expectedSha) {
      return NextResponse.json({
        error: "branch tip changed; review the latest commit and confirm deletion again",
        currentSha: latestSha,
      }, { status: 409 });
    }
    return NextResponse.json({ error: "ref deletion failed" }, { status: 500 });
  }

  await db.delete(branches).where(and(eq(branches.repoId, r.repoId), eq(branches.name, branch)));
  await db.insert(activities).values({
    repoId: r.repoId,
    userId: user.id,
    type: "branch_deleted",
    data: { branch },
  });
  await recordAudit({ actorId: user.id, actorHandle: user.handle, action: "branch.delete", targetType: "branch", targetId: `${org}/${repo}@${branch}` });

  return NextResponse.json({ ok: true });
}
