// PATCH /api/[org]/[repo]/issues/[number] — edit title/description,
// open/close, and set labels on an intent. Write-gated.

import { NextResponse } from "next/server";
import { and, eq, inArray } from "drizzle-orm";
import { db, intents, activities, intentAssignees, users, organizations, orgMembers, recordAudit } from "@forge/db";
import { findVisibleRepo, requireWritableRepo } from "@/server/authz";

const MAX_TITLE = 200;
const MAX_LABELS = 10;

export async function GET(_req: Request, { params }: { params: Promise<{ org: string; repo: string; number: string }> }) {
  const { org, repo, number } = await params;
  const num = Number(number);
  if (!Number.isSafeInteger(num) || num < 1) return NextResponse.json({ error: "invalid issue number" }, { status: 400 });

  const visibleRepo = await findVisibleRepo(org, repo);
  if (!visibleRepo) return NextResponse.json({ error: "repo not found" }, { status: 404 });
  const intent = (await db.select({ status: intents.status, planState: intents.planState, planError: intents.planError, updatedAt: intents.updatedAt })
    .from(intents)
    .where(and(eq(intents.repoId, visibleRepo.repoId), eq(intents.number, num)))
    .limit(1))[0];
  if (!intent) return NextResponse.json({ error: "issue not found" }, { status: 404 });

  return NextResponse.json(
    { status: intent.status, planState: intent.planState, planError: intent.planError, updatedAt: intent.updatedAt.toISOString() },
    { headers: { "Cache-Control": "no-store, max-age=0" } },
  );
}

export async function PATCH(req: Request, { params }: { params: Promise<{ org: string; repo: string; number: string }> }) {
  const { org, repo, number } = await params;
  const num = Number(number);
  const gate = await requireWritableRepo(org, repo);
  if (!gate.ok) return gate.response;
  const r = gate.repo;
  const user = gate.user;

  const body = (await req.json().catch(() => ({}))) as {
    title?: string;
    description?: string;
    status?: string;
    labels?: string[];
    assignees?: string[]; // handles
  };

  const intentRows = await db
    .select()
    .from(intents)
    .where(and(eq(intents.repoId, r.repoId), eq(intents.number, num)))
    .limit(1);
  const intent = intentRows[0];
  if (!intent) return NextResponse.json({ error: "intent not found" }, { status: 404 });

  const update: Partial<typeof intents.$inferInsert> = { updatedAt: new Date() };
  if (body.title !== undefined) {
    const title = body.title.trim();
    if (!title) return NextResponse.json({ error: "title cannot be empty" }, { status: 400 });
    if (title.length > MAX_TITLE) return NextResponse.json({ error: `title too long (max ${MAX_TITLE})` }, { status: 400 });
    update.title = title;
  }
  if (body.description !== undefined) {
    const description = body.description.trim();
    if (description.length > 20000) {
      return NextResponse.json({ error: "description too long (max 20000)" }, { status: 400 });
    }
    update.description = description || null;
  }
  if (body.status !== undefined) {
    if (body.status !== "open" && body.status !== "closed") {
      return NextResponse.json({ error: "status must be open or closed" }, { status: 400 });
    }
    // State machine: 'done' is owned by the PR pipeline (merge / Fixes #n)
    // and must not be hand-reopened; a closed done-intent stays done.
    // Any other state may move to closed; only closed may reopen.
    if (intent.status === "done") {
      return NextResponse.json({ error: "intent is done (merged) — its lifecycle is owned by the PR pipeline" }, { status: 409 });
    }
    if (body.status === "open" && intent.status !== "closed") {
      return NextResponse.json({ error: "intent is not closed" }, { status: 409 });
    }
    update.status = body.status;
    update.closedAt = body.status === "closed" ? new Date() : null;
  }
  if (body.labels !== undefined) {
    if (!Array.isArray(body.labels)) return NextResponse.json({ error: "labels must be an array" }, { status: 400 });
    const labels = [...new Set(body.labels.map((l) => String(l).trim()).filter(Boolean))];
    if (labels.length > MAX_LABELS) return NextResponse.json({ error: `max ${MAX_LABELS} labels` }, { status: 400 });
    update.labels = labels;
  }

  if (body.assignees !== undefined) {
    if (!Array.isArray(body.assignees)) return NextResponse.json({ error: "assignees must be an array of handles" }, { status: 400 });
    const handles = [...new Set(body.assignees.map((a) => String(a).trim().toLowerCase()).filter(Boolean))];
    if (handles.length > 10) return NextResponse.json({ error: "max 10 assignees" }, { status: 400 });
    // All assignees must exist and be org members (strangers would never
    // see the issue in their scoped feeds).
    const resolved = handles.length
      ? await db.select({ id: users.id, handle: users.handle }).from(users).where(inArray(users.handle, handles))
      : [];
    if (resolved.length !== handles.length) {
      return NextResponse.json({ error: "unknown user handle(s)" }, { status: 400 });
    }
    for (const u of resolved) {
      const member = (await db
        .select({ id: orgMembers.id })
        .from(orgMembers)
        .where(and(eq(orgMembers.orgId, r.orgId), eq(orgMembers.userId, u.id)))
        .limit(1))[0];
      const isOwner = (await db
        .select({ ownerId: organizations.ownerId })
        .from(organizations)
        .where(eq(organizations.id, r.orgId))
        .limit(1))[0]?.ownerId === u.id;
      if (!member && !isOwner) {
        return NextResponse.json({ error: `@${u.handle} is not a member of this organization` }, { status: 400 });
      }
    }
    // Replace the assignment set atomically-ish: delete then insert.
    await db.delete(intentAssignees).where(eq(intentAssignees.intentId, intent.id));
    if (resolved.length) {
      await db.insert(intentAssignees)
        .values(resolved.map((u) => ({ intentId: intent.id, userId: u.id })))
        .onConflictDoNothing();
    }
  }

  await db.update(intents).set(update).where(eq(intents.id, intent.id));

  if (body.status !== undefined) {
    await db.insert(activities).values({
      repoId: r.repoId,
      userId: user.id,
      type: body.status === "closed" ? "intent_closed" : "intent_reopened",
      data: { title: intent.title, number: num },
    });
  }
  await recordAudit({
    actorId: user.id,
    actorHandle: user.handle,
    action: body.status !== undefined ? "intent.status_update" : "intent.edit",
    targetType: "intent",
    targetId: `${org}/${repo}#${num}`,
    data: body.status !== undefined ? { status: body.status } : {},
  });

  return NextResponse.json({ ok: true });
}
