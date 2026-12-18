// PATCH/DELETE /api/[org]/[repo]/releases/[tagName]. Tag identity and target
// remain immutable; metadata can be edited and deletion removes the Git ref.

import { NextResponse } from "next/server";
import { and, eq, sql } from "drizzle-orm";
import { db, releases, recordAudit } from "@forge/db";
import { createTag, deleteTagIfMatches, repoGitDir, revParse } from "@forge/git";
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

  const [release] = await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${gate.repo.repoId}, hashtext(${"forge:release:" + tagName}))`);
    return tx.update(releases)
      .set(update)
      .where(and(eq(releases.repoId, gate.repo.repoId), eq(releases.tagName, tagName)))
      .returning({ id: releases.id });
  });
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

  const gitDir = repoGitDir(org, repo);
  const removedTag: { value: { name: string; targetSha: string } | null } = { value: null };
  let deletion: "deleted" | "already-deleted" | "missing" | "tag-missing" | "tag-changed";
  try {
    deletion = await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${gate.repo.repoId}, hashtext(${"forge:release:" + tagName}))`);
      const where = and(eq(releases.repoId, gate.repo.repoId), eq(releases.tagName, tagName));
      const release = (await tx.select({ id: releases.id, name: releases.name, targetSha: releases.targetSha })
        .from(releases).where(where).limit(1))[0];
      if (!release) return "missing";

      const tagRefSha = await revParse(gitDir, `refs/tags/${tagName}`);
      if (!tagRefSha) return "tag-missing";
      const tagTargetSha = await revParse(gitDir, `refs/tags/${tagName}^{commit}`);
      if (tagTargetSha !== release.targetSha) return "tag-changed";
      try {
        await deleteTagIfMatches(gitDir, tagName, tagRefSha);
      } catch {
        return "tag-changed";
      }
      removedTag.value = { name: release.name, targetSha: release.targetSha };

      const [deleted] = await tx.delete(releases).where(where).returning({ id: releases.id });
      return deleted ? "deleted" : "already-deleted";
    });
  } catch {
    // Git refs cannot participate in the database transaction. Restore the
    // release tag only after the row transaction rolls back; createTag refuses
    // to overwrite a concurrently-created ref.
    if (removedTag.value) {
      try {
        if (!(await revParse(gitDir, `refs/tags/${tagName}`))) {
          await createTag(gitDir, tagName, removedTag.value.targetSha, `Release ${removedTag.value.name}`, {
            name: gate.user.name,
            email: `${gate.user.handle}@forge.users`,
          });
        }
      } catch (restoreError) {
        console.error(`[release] failed to restore ${org}/${repo}@${tagName} after database rollback:`, restoreError);
      }
    }
    return NextResponse.json({ error: "release could not be deleted; refresh the release list before retrying" }, { status: 500 });
  }

  if (deletion === "missing") return NextResponse.json({ error: "release not found" }, { status: 404 });
  if (deletion === "tag-missing") return NextResponse.json({ error: "release tag is missing from Git; the release was not deleted" }, { status: 409 });
  if (deletion === "tag-changed") return NextResponse.json({ error: "release tag changed during deletion; refresh and retry" }, { status: 409 });
  if (deletion === "already-deleted") return NextResponse.json({ ok: true, tagName, alreadyDeleted: true });

  await recordAudit({
    actorId: gate.user.id,
    actorHandle: gate.user.handle,
    action: "release.delete",
    targetType: "release",
    targetId: `${org}/${repo}@${tagName}`,
  });
  return NextResponse.json({ ok: true, tagName });
}
