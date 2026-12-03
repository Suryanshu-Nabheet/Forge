// POST /api/[org]/[repo]/pulls/[number]/threads — resolve or unresolve an
// inline review thread (identified by its root comment id). Write-gated.

import { NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { db, pullRequests, reviewComments, recordAudit } from "@forge/db";
import { requireWritableRepo } from "@/server/authz";

export async function POST(req: Request, { params }: { params: Promise<{ org: string; repo: string; number: string }> }) {
  const { org, repo, number } = await params;
  const num = Number(number);
  const gate = await requireWritableRepo(org, repo);
  if (!gate.ok) return gate.response;
  const user = gate.user;

  const body = (await req.json().catch(() => ({}))) as { rootId?: number; resolved?: boolean };
  if (!Number.isInteger(body.rootId)) {
    return NextResponse.json({ error: "rootId required" }, { status: 400 });
  }

  // Only thread ROOTS carry resolution state; replies inherit at render.
  const root = (await db
    .select({ id: reviewComments.id, prId: reviewComments.prId, inReplyTo: reviewComments.inReplyTo, kind: reviewComments.kind })
    .from(reviewComments)
    .where(eq(reviewComments.id, body.rootId!))
    .limit(1))[0];
  if (!root || root.prId === null) return NextResponse.json({ error: "thread not found" }, { status: 404 });
  if (root.inReplyTo !== null) {
    return NextResponse.json({ error: "resolve the thread root, not a reply" }, { status: 400 });
  }
  if (root.kind === "ai_review") {
    return NextResponse.json({ error: "AI findings are managed by the reviewer job" }, { status: 400 });
  }

  const pr = (await db
    .select({ id: pullRequests.id })
    .from(pullRequests)
    .where(and(eq(pullRequests.repoId, gate.repo.repoId), eq(pullRequests.number, num)))
    .limit(1))[0];
  if (!pr) return NextResponse.json({ error: "pr not found" }, { status: 404 });
  if (root.prId !== pr.id) return NextResponse.json({ error: "thread belongs to a different PR" }, { status: 400 });

  const resolved = body.resolved !== false; // default resolve
  await db
    .update(reviewComments)
    .set({ resolvedAt: resolved ? new Date() : null, resolvedBy: resolved ? user.id : null })
    .where(eq(reviewComments.id, root.id));

  await recordAudit({
    actorId: user.id,
    actorHandle: user.handle,
    action: resolved ? "review_thread.resolve" : "review_thread.unresolve",
    targetType: "pr",
    targetId: `${org}/${repo}#${num}`,
    data: { rootId: body.rootId },
  });
  return NextResponse.json({ ok: true, resolved });
}
