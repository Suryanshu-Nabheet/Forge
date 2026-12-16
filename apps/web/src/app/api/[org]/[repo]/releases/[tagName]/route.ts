// PATCH/DELETE /api/[org]/[repo]/releases/[tagName]. Tag identity and target
// remain immutable; metadata can be edited and deletion removes the Git ref.

import { NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { db, releases, recordAudit } from "@forge/db";
import { createTag, deleteTag, repoGitDir } from "@forge/git";
import { requireWritableRepo } from "@/server/authz";

type RouteContext = { params: Promise<{ org: string; repo: string; tagName: string }> };

export async function PATCH(req: Request, { params }: RouteContext) {
  const { org, repo, tagName } = await params;
  const gate = await requireWritableRepo(org, repo);
  if (!gate.ok) return gate.response;

  const body = await req.json().catch(() => null) as {
    name?: unknown;
    notes?: unknown;
    prerelease?: unknown;
    tagName?: unknown;
    targetRef?: unknown;
  } | null;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json({ error: "a release update is required" }, { status: 400 });
  }
  if (body.tagName !== undefined || body.targetRef !== undefined) {
    return NextResponse.json({ error: "release tag and target are immutable" }, { status: 400 });
  }

  const update: { name?: string; notes?: string | null; isPrerelease?: boolean } = {};
  if (body.name !== undefined) {
    if (typeof body.name !== "string" || !body.name.trim() || body.name.trim().length > 200) {
      return NextResponse.json({ error: "name must be between 1 and 200 characters" }, { status: 400 });
    }
    update.name = body.name.trim();
  }
  if (body.notes !== undefined) {
    if (body.notes !== null && typeof body.notes !== "string") {
      return NextResponse.json({ error: "notes must be a string or null" }, { status: 400 });
    }
    if (typeof body.notes === "string" && body.notes.length > 100_000) {
      return NextResponse.json({ error: "notes must be 100000 characters or fewer" }, { status: 400 });
    }
    update.notes = typeof body.notes === "string" ? body.notes.trim() || null : null;
  }
  if (body.prerelease !== undefined) {
    if (typeof body.prerelease !== "boolean") {
      return NextResponse.json({ error: "prerelease must be a boolean" }, { status: 400 });
    }
    update.isPrerelease = body.prerelease;
  }
  if (Object.keys(update).length === 0) {
    return NextResponse.json({ error: "provide name, notes, or prerelease to update" }, { status: 400 });
  }

  const [release] = await db.update(releases)
    .set(update)
    .where(and(eq(releases.repoId, gate.repo.repoId), eq(releases.tagName, tagName)))
    .returning({ id: releases.id });
  if (!release) return NextResponse.json({ error: "release not found" }, { status: 404 });

  await recordAudit({
    actorId: gate.user.id,
    actorHandle: gate.user.handle,
    action: "release.update",
    targetType: "release",
    targetId: `${org}/${repo}@${tagName}`,
    data: { fields: Object.keys(update) },
  });
  return NextResponse.json({ ok: true, tagName });
}

export async function DELETE(_req: Request, { params }: RouteContext) {
  const { org, repo, tagName } = await params;
  const gate = await requireWritableRepo(org, repo);
  if (!gate.ok) return gate.response;

  const where = and(eq(releases.repoId, gate.repo.repoId), eq(releases.tagName, tagName));
  const release = (await db.select({ id: releases.id, name: releases.name, targetSha: releases.targetSha })
    .from(releases).where(where).limit(1))[0];
  if (!release) return NextResponse.json({ error: "release not found" }, { status: 404 });

  const gitDir = repoGitDir(org, repo);
  try {
    await deleteTag(gitDir, tagName);
  } catch {
    return NextResponse.json({ error: "release tag could not be deleted from Git" }, { status: 409 });
  }

  try {
    const [deleted] = await db.delete(releases).where(where).returning({ id: releases.id });
    if (!deleted) {
      // Another request already removed the row. Keep the tag deleted too;
      // restoring it here would leave an orphan ref with no release record.
      return NextResponse.json({ ok: true, tagName, alreadyDeleted: true });
    }
  } catch {
    // Git refs cannot participate in a PostgreSQL transaction. If the row
    // deletion fails, restore a tag to the same release commit before returning.
    await createTag(gitDir, tagName, release.targetSha, `Release ${release.name}`, {
      name: gate.user.name,
      email: `${gate.user.handle}@forge.users`,
    }).catch(() => {});
    return NextResponse.json({ error: "release could not be deleted; the Git tag was restored when possible" }, { status: 500 });
  }

  await recordAudit({
    actorId: gate.user.id,
    actorHandle: gate.user.handle,
    action: "release.delete",
    targetType: "release",
    targetId: `${org}/${repo}@${tagName}`,
  });
  return NextResponse.json({ ok: true, tagName });
}
