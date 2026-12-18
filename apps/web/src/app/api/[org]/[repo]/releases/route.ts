// GET/POST /api/[org]/[repo]/releases — list and create releases.
// POST creates the git tag (annotated, on the bare repo) and the release
// row in one step. Reads follow repo visibility; mutations require write access.

import { NextResponse } from "next/server";
import { and, desc, eq, sql } from "drizzle-orm";
import { db, releases, activities, recordAudit } from "@forge/db";
import { createTag, deleteTagIfMatches, revParse, repoGitDir } from "@forge/git";
import { findVisibleRepo, requireWritableRepo } from "@/server/authz";
import { dispatchWebhookEvent } from "@forge/jobs";

const TAG_NAME_RE = /^v?[0-9A-Za-z._][0-9A-Za-z._-]{0,39}$/;
// SECURITY: a leading dash makes git consume the tag name as an option
// (-f force-creates a sha-named tag, -e edits, -u spawns gpg…), and a
// bare 40-hex name poisons every rev-parse in the repo (git disambiguates
// tags over branches). Both are hard-rejected; names must also start with
// a letter/digit (the RE above) so they can never be flag-shaped or
// sha-colliding, and must not collide with an existing branch.
function tagGuards(tagName: string): string | null {
  if (!TAG_NAME_RE.test(tagName)) return "tag name: 1-40 chars, must start with letter/digit/dot (optional leading v)";
  if (/^[0-9a-f]{40}$/.test(tagName)) return "tag name cannot be a full commit sha (ambiguous for every rev-parse)";
  return null;
}

export async function GET(_req: Request, { params }: { params: Promise<{ org: string; repo: string }> }) {
  const { org, repo } = await params;
  const visible = await findVisibleRepo(org, repo);
  if (!visible) return NextResponse.json({ error: "repo not found" }, { status: 404 });
  const rows = await db
    .select()
    .from(releases)
    .where(eq(releases.repoId, visible.repoId))
    .orderBy(desc(releases.id))
    .limit(50);
  return NextResponse.json({ releases: rows });
}

export async function POST(req: Request, { params }: { params: Promise<{ org: string; repo: string }> }) {
  const { org, repo } = await params;
  const gate = await requireWritableRepo(org, repo);
  if (!gate.ok) return gate.response;
  const r = gate.repo;
  const user = gate.user;

  const body = (await req.json().catch(() => ({}))) as {
    tagName?: string;
    name?: string;
    notes?: string;
    targetRef?: string; // branch or sha; default = default branch head
    prerelease?: boolean;
  };
  const gitDir = repoGitDir(org, repo);
  const tagName = (body.tagName ?? "").trim();
  const tagProblem = tagGuards(tagName);
  if (tagProblem) return NextResponse.json({ error: tagProblem }, { status: 400 });
  // A tag whose name collides with a branch makes rev-parse ambiguous
  // (git prefers tags) — silently corrupting default-branch resolution.
  const { listBranches } = await import("@forge/git");
  if ((await listBranches(gitDir)).includes(tagName)) {
    return NextResponse.json({ error: "a branch with this name exists — tag would shadow it in every rev-parse" }, { status: 409 });
  }
  const name = (body.name ?? tagName).trim();
  if (!name) return NextResponse.json({ error: "release name required" }, { status: 400 });

  const targetRef = (body.targetRef ?? "").trim() || r.defaultBranch;
  const targetSha = await revParse(gitDir, targetRef);
  if (!targetSha) return NextResponse.json({ error: `cannot resolve target: ${targetRef}` }, { status: 400 });
  const notes = body.notes?.trim() || null;
  const isPrerelease = body.prerelease === true;

  // A browser may lose the successful response and retry the same request.
  // Report that exact release as success without repeating its side effects.
  const result = await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${r.repoId}, hashtext(${"forge:release:" + tagName}))`);
    const existing = (await tx
      .select({
        id: releases.id,
        targetSha: releases.targetSha,
        name: releases.name,
        notes: releases.notes,
        isPrerelease: releases.isPrerelease,
      })
      .from(releases)
      .where(and(eq(releases.repoId, r.repoId), eq(releases.tagName, tagName)))
      .limit(1))[0];
    if (existing) {
      const sameRelease = existing.targetSha === targetSha
        && existing.name === name
        && existing.notes === notes
        && existing.isPrerelease === isPrerelease;
      return sameRelease ? { kind: "existing" as const, id: existing.id } : { kind: "conflict" as const };
    }

    try {
      await createTag(gitDir, tagName, targetSha, `Release ${name}`, {
        name: user.name,
        email: `${user.handle}@forge.users`,
      });
    } catch {
      return { kind: "tag-conflict" as const };
    }

    const tagRefSha = await revParse(gitDir, `refs/tags/${tagName}`);
    const tagTargetSha = await revParse(gitDir, `refs/tags/${tagName}^{commit}`);
    if (!tagRefSha || tagTargetSha !== targetSha) return { kind: "tag-changed" as const };

    try {
      const [release] = await tx
        .insert(releases)
        .values({
          repoId: r.repoId,
          tagName,
          targetSha,
          name,
          notes,
          isPrerelease,
          authorId: user.id,
        })
        .returning({ id: releases.id });

      await tx.insert(activities).values({
        repoId: r.repoId,
        userId: user.id,
        type: "release_published",
        data: { tag: tagName, name },
      });
      return { kind: "created" as const, id: release!.id };
    } catch (error) {
      try {
        const currentTargetSha = await revParse(gitDir, `refs/tags/${tagName}^{commit}`);
        if (currentTargetSha === targetSha) await deleteTagIfMatches(gitDir, tagName, tagRefSha);
      } catch (cleanupError) {
        console.error(`[release] failed to remove ${org}/${repo}@${tagName} after database rollback:`, cleanupError);
      }
      throw error;
    }
  });

  if (result.kind === "existing") {
    return NextResponse.json({ ok: true, id: result.id, tagName, alreadyPublished: true });
  }
  if (result.kind === "conflict") return NextResponse.json({ error: "release already exists for this tag" }, { status: 409 });
  if (result.kind === "tag-conflict") return NextResponse.json({ error: "tag creation failed — does the tag already exist?" }, { status: 409 });
  if (result.kind === "tag-changed") return NextResponse.json({ error: "tag changed while publishing; no release was created" }, { status: 409 });
  const releaseId = result.id;

  await recordAudit({ actorId: user.id, actorHandle: user.handle, action: "release.create", targetType: "release", targetId: `${org}/${repo}@${tagName}` });
  void dispatchWebhookEvent(r.repoId, {
    event: "release",
    repository: { org, name: repo, visibility: r.visibility },
    sender: { handle: user.handle, name: user.name },
    release: { tag: tagName, name, targetSha },
  }).catch(() => {});
  return NextResponse.json({ ok: true, id: releaseId, tagName });
}
