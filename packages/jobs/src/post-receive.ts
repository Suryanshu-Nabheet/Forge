// post-receive hook handler: sync refs to DB, auto-open PRs, enqueue jobs.

import { and, eq, inArray, sql } from "drizzle-orm";
import { createHash } from "node:crypto";
import { db, withAdvisoryLock, type DbSession } from "@forge/db";
import { organizations, repositories, branches, commits, pullRequests, intents, intentLinks, jobQueue, embeddingIndexes, activities, users, prReviewRequests } from "@forge/db";
import { embeddingProviderKey, embeddingProviderModel } from "@forge/ai";
import { repoGitDir, revParse, revListCommits, commitParents, commitStats, listBranchRefs } from "@forge/git";
import { dispatchWebhookEvent } from "./webhooks";
import { parseQueuedJob, type JobQueueName } from "./queued-job";
import type { JobPayload } from "@forge/shared";

interface PostReceiveBody {
  org: string;
  repo: string;
  updates: Array<{ old: string; new: string; ref: string }>;
}

type OpenedPullRequest = { number: number; title: string; baseBranch: string; headBranch: string };
const ZERO_SHA = "0".repeat(40);

/** Repair branch and downstream metadata from authoritative bare Git refs. */
export async function reconcileRepositoryBranches(orgSlug: string, repoName: string): Promise<{ ok: true; handled: number }> {
  const repoRows = await db
    .select({ repoId: repositories.id })
    .from(repositories)
    .innerJoin(organizations, eq(organizations.id, repositories.orgId))
    .where(and(eq(organizations.slug, orgSlug), eq(repositories.name, repoName)))
    .limit(1);
  const repo = repoRows[0];
  if (!repo) throw new Error(`unknown repo ${orgSlug}/${repoName}`);

  const gitDir = repoGitDir(orgSlug, repoName);
  const [refs, tracked] = await Promise.all([
    listBranchRefs(gitDir),
    db.select({ name: branches.name, commitSha: branches.commitSha }).from(branches)
      .where(eq(branches.repoId, repo.repoId)),
  ]);
  const trackedByName = new Map(tracked.map((branch) => [branch.name, branch.commitSha]));
  const liveNames = new Set(refs.map((ref) => ref.name));
  const updates: PostReceiveBody["updates"] = [];

  for (const ref of refs) {
    const oldSha = trackedByName.get(ref.name);
    if (oldSha !== ref.sha) {
      updates.push({ old: oldSha ?? ZERO_SHA, new: ref.sha, ref: `refs/heads/${ref.name}` });
    }
  }
  for (const branch of tracked) {
    if (!liveNames.has(branch.name)) {
      updates.push({ old: branch.commitSha, new: ZERO_SHA, ref: `refs/heads/${branch.name}` });
    }
  }

  return updates.length === 0
    ? { ok: true, handled: 0 }
    : handlePostReceive({ org: orgSlug, repo: repoName, updates });
}

export async function handlePostReceive(body: PostReceiveBody): Promise<{ ok: true; handled: number }> {
  const { org: orgSlug, repo: repoName, updates } = body;
  const rows = await db
    .select({ repoId: repositories.id, defaultBranch: repositories.defaultBranch, orgId: organizations.id, visibility: repositories.visibility })
    .from(repositories)
    .innerJoin(organizations, eq(organizations.id, repositories.orgId))
    .where(and(eq(organizations.slug, orgSlug), eq(repositories.name, repoName)))
    .limit(1);
  const repo = rows[0];
  if (!repo) throw new Error(`unknown repo ${orgSlug}/${repoName}`);

  const gitDir = repoGitDir(orgSlug, repoName);
  let handled = 0;

  for (const u of updates) {
    const branchMatch = /^refs\/heads\/(.+)$/.exec(u.ref);
    const tagMatch = /^refs\/tags\/(.+)$/.exec(u.ref);

    if (branchMatch) {
      const branchName = branchMatch[1]!;
      const result = await withAdvisoryLock(repo.repoId, `branch:${branchName}`, async (session) => {
        // A callback can be delayed or replayed after Git has advanced again.
        // The ref observed under the per-branch lock is the authoritative tip.
        const liveSha = await revParse(gitDir, u.ref);
        if (!liveSha) {
          await session.delete(branches).where(and(eq(branches.repoId, repo.repoId), eq(branches.name, branchName)));
          return { liveSha: null, openedPullRequest: null };
        }
        // Keep ref metadata, PR state, activity, and queued work atomic. If
        // this process fails mid-sync, a callback replay starts from the old
        // database state and can safely repeat the whole operation.
        const openedPullRequest = await session.transaction((tx) =>
          syncBranch(tx, gitDir, repo.repoId, repo.defaultBranch, branchName, liveSha, orgSlug, repoName),
        );
        return { liveSha, openedPullRequest };
      });
      handled++;
      if (result.openedPullRequest) {
        void dispatchWebhookEvent(repo.repoId, {
          event: "pull_request",
          repository: { org: orgSlug, name: repoName, visibility: repo.visibility },
          pullRequest: {
            number: result.openedPullRequest.number,
            title: result.openedPullRequest.title,
            base: result.openedPullRequest.baseBranch,
            head: result.openedPullRequest.headBranch,
            status: "open",
          },
        }).catch(() => {});
      }
      // Only the callback for the live ref update emits a push event. A stale
      // callback still repairs metadata but cannot announce an old tip again.
      if (result.liveSha && result.liveSha === u.new && u.new !== u.old) {
        void firePushWebhook(repo.repoId, orgSlug, repoName, branchName, u.old, result.liveSha, gitDir).catch(() => {});
      }
    }
    if (tagMatch) handled++;
  }

  return { ok: true, handled };
}

async function syncBranch(
  database: DbSession,
  gitDir: string,
  repoId: number,
  repoDefaultBranch: string,
  branchName: string,
  newSha: string,
  orgSlug: string,
  repoName: string,
): Promise<OpenedPullRequest | null> {
  // 1. Read the OLD sha BEFORE upserting — the incremental import range
  // (old..new) depends on the pre-push value, and the upsert overwrites it.
  const prior = (await database
    .select({ commitSha: branches.commitSha })
    .from(branches)
    .where(and(eq(branches.repoId, repoId), eq(branches.name, branchName)))
    .limit(1))[0];
  const oldSha = prior?.commitSha ?? null;
  const branchChanged = oldSha !== newSha;

  // 2. Upsert branch row. handlePostReceive holds a database advisory lock
  // for this repo/branch and resolves the live Git tip before this function.
  const isDefault = branchName === repoDefaultBranch;
  await database
    .insert(branches)
    .values({ repoId, name: branchName, commitSha: newSha, isDefault })
    .onConflictDoUpdate({
      target: [branches.repoId, branches.name],
      set: { commitSha: newSha, updatedAt: new Date() },
    });

  // 3. Import new commits (old..new); if branch is new, import last 500.
  const range = oldSha && oldSha !== "0".repeat(40) ? `${oldSha}..${newSha}` : null;

  const newCommits = range
    ? await revListCommits(gitDir, range, 500)
    : await revListCommits(gitDir, newSha, 500);

  for (const c of newCommits) {
    const parents = await commitParents(gitDir, c.sha);
    const stats = await commitStats(gitDir, c.sha);
    await database
      .insert(commits)
      .values({
        repoId,
        sha: c.sha,
        message: c.message,
        authorName: c.authorName,
        authorEmail: c.authorEmail,
        authoredAt: new Date(c.authoredAt),
        committedAt: new Date(c.committedAt),
        parentShas: parents,
        additions: stats.additions,
        deletions: stats.deletions,
      })
      .onConflictDoNothing();
  }

  // 3. update repo updatedAt
  await database.update(repositories).set({ updatedAt: new Date() }).where(eq(repositories.id, repoId));

  // 4. auto-open or update PR for i{n}-* branches
  const intentMatch = /^i(\d+)-/.exec(branchName);
  let openedPullRequest: OpenedPullRequest | null = null;
  if (intentMatch) {
    const intentNumber = Number(intentMatch[1]!);
    const intent = await database
      .select()
      .from(intents)
      .where(and(eq(intents.repoId, repoId), eq(intents.number, intentNumber)))
      .limit(1);
    if (intent[0]) {
      const it = intent[0];
      // find-or-open PR for this branch targeting repo default branch
      const openPr = await database
        .select()
        .from(pullRequests)
        .where(and(eq(pullRequests.repoId, repoId), eq(pullRequests.headBranch, branchName), eq(pullRequests.status, "open")))
        .limit(1);
      let prId: number;
      let prNumber: number;
      let createdPr = false;
      if (openPr[0]) {
        prId = openPr[0]!.id;
        prNumber = openPr[0]!.number;
        await database.update(pullRequests).set({ headSha: newSha, updatedAt: new Date() }).where(eq(pullRequests.id, prId));
      } else {
        const baseSha = await revParse(gitDir, repoDefaultBranch);
        // Retry on unique-number conflicts from concurrent pushes. A conflict
        // on the open-head-branch partial index means a concurrent push already
        // opened the PR for this branch — adopt that PR instead of failing.
        let pr: { id: number; number: number } | undefined;
        for (let attempt = 0; attempt < 3 && !pr; attempt++) {
          const [{ max }] = await database
            .select({ max: sql<number>`coalesce(max(${pullRequests.number}), 0)` })
            .from(pullRequests)
            .where(eq(pullRequests.repoId, repoId));
          try {
            [pr] = await database
              .insert(pullRequests)
              .values({
                repoId,
                number: max + 1,
                // Conventional-commit style title from the branch slug,
                // with the intent linked in the description.
                title: autoPrTitle(branchName, it.title),
                description: `Implements intent #${it.number}: ${it.title}\n\nAuto-opened from branch \`${branchName}\`.`,
                baseBranch: repoDefaultBranch,
                headBranch: branchName,
                headSha: newSha,
                baseSha,
                authorId: it.authorId,
                intentId: it.id,
              })
              .returning({ id: pullRequests.id, number: pullRequests.number });
          } catch (err) {
            const existingPr = (await database
              .select({ id: pullRequests.id, number: pullRequests.number })
              .from(pullRequests)
              .where(and(
                eq(pullRequests.repoId, repoId),
                eq(pullRequests.headBranch, branchName),
                eq(pullRequests.status, "open"),
              ))
              .limit(1))[0];
            if (existingPr) {
              // Concurrent creator won the race; sync it and reuse it.
              await database.update(pullRequests).set({ headSha: newSha, updatedAt: new Date() }).where(eq(pullRequests.id, existingPr.id));
              pr = existingPr;
              break;
            }
            if (attempt === 2) throw err;
            await new Promise((r) => setTimeout(r, 50 + Math.random() * 100));
          }
        }
        if (!pr) throw new Error("pr creation failed");
        prId = pr.id;
        prNumber = pr.number;
        createdPr = true;
        openedPullRequest = {
          number: prNumber,
          title: it.title,
          baseBranch: repoDefaultBranch,
          headBranch: branchName,
        };

        // CODEOWNERS auto-assignment (best-effort; never fails the push).
        try {
          const { codeownersReviewers } = await import("./codeowners");
          const changedPaths = await changedPathsBetween(gitDir, repoDefaultBranch, newSha);
          const handles = await codeownersReviewers(gitDir, newSha, changedPaths);
          if (handles.length > 0) {
            const ownerRows = await database.select({ id: users.id, handle: users.handle }).from(users)
              .where(inArray(users.handle, handles));
            const authorId = it.authorId;
            for (const o of ownerRows) {
              if (o.id === authorId) continue; // never request review from the author
              await database.insert(prReviewRequests)
                .values({ prId, userId: o.id, source: "codeowners" })
                .onConflictDoNothing();
            }
          }
        } catch (err) {
          console.error("[post-receive] codeowners assignment failed:", err);
        }

        await database.insert(activities).values({
          repoId,
          userId: it.authorId,
          type: "pr_opened",
          data: { title: it.title, number: prNumber, branch: branchName },
        });
      }

      // Repair intent links even if an earlier callback created the PR but
      // failed before updating the intent. Keep these writes idempotent.
      await database.update(intents).set({ linkedPrId: prId, status: "in_review" }).where(eq(intents.id, it.id));
      await database.insert(intentLinks).values({ intentId: it.id, kind: "pr", value: String(prNumber) }).onConflictDoNothing();

      // link intent to the pushed commit (idempotent across re-pushes)
      await database
        .insert(intentLinks)
        .values({ intentId: it.id, kind: "commit", value: newSha })
        .onConflictDoNothing();

      // Replayed callbacks still repair links, but don't repeat work when the
      // branch SHA is unchanged. A newly created PR always needs its checks.
      if (branchChanged || createdPr) {
        await enqueue("pr_review", { repoId, prId }, database);
        await enqueue("preview_build", { repoId, prId, commitSha: newSha, branch: branchName }, database);
      }
    }
  }

  // 6. Index changed refs for search freshness; duplicate callbacks are no-ops.
  if (branchChanged) {
    const jobId = await enqueue("semantic_index", { repoId, branch: branchName, commitSha: newSha }, database);
    await database.insert(embeddingIndexes).values({
      repoId,
      branch: branchName,
      commitSha: newSha,
      providerKey: embeddingProviderKey(),
      model: embeddingProviderModel(),
      status: "queued",
      error: null,
      dimension: null,
      jobId,
      updatedAt: new Date(),
    }).onConflictDoUpdate({
      target: [embeddingIndexes.repoId, embeddingIndexes.branch],
      set: {
        commitSha: newSha,
        providerKey: embeddingProviderKey(),
        model: embeddingProviderModel(),
        status: "queued",
        error: null,
        dimension: null,
        jobId,
        updatedAt: new Date(),
      },
    });
  }
  return openedPullRequest;
}

export async function enqueue<K extends JobQueueName>(queue: K, payload: JobPayload<K>, database: DbSession = db): Promise<number> {
  const validated = parseQueuedJob(queue, payload);
  const [job] = await database.insert(jobQueue).values({ queue: validated.queue, payload: validated.payload }).returning({ id: jobQueue.id });
  if (!job) throw new Error("enqueue failed");
  return job.id;
}

/** Push webhook: ship the ref update + up to 20 commit summaries. */
async function firePushWebhook(
  repoId: number,
  orgSlug: string,
  repoName: string,
  branch: string,
  oldSha: string,
  newSha: string,
  gitDir: string,
): Promise<void> {
  const repoRows = await db
    .select({ visibility: repositories.visibility })
    .from(repositories)
    .where(eq(repositories.id, repoId))
    .limit(1);
  if (!repoRows[0]) return;
  let commitSummaries: Array<{ sha: string; message: string; author: string }> = [];
  try {
    const raw = await revListCommits(gitDir, newSha, 20);
    commitSummaries = raw.map((c) => ({ sha: c.sha, message: c.message, author: c.authorName }));
  } catch { /* empty repo edge */ }
  const idempotencyKey = createHash("sha256")
    .update(JSON.stringify([branch, oldSha, newSha]))
    .digest("hex");
  await dispatchWebhookEvent(repoId, {
    event: "push",
    repository: { org: orgSlug, name: repoName, visibility: repoRows[0].visibility },
    ref: `refs/heads/${branch}`,
    commits: commitSummaries,
  }, idempotencyKey);
}

/** Paths changed between base and head via diff-tree (name-only). */
async function changedPathsBetween(gitDir: string, base: string, head: string): Promise<string[]> {
  try {
    const { gitIn } = await import("@forge/git");
    const out = await gitIn(gitDir, ["diff-tree", "--no-commit-id", "--name-only", "-r", base, head]);
    return out.split("\n").map((l) => l.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * Draft a conventional-commit-ish PR title from the intent branch name:
 * `i12-fix-login-timeout` -> "Fix login timeout (i12)". Falls back to the
 * intent title when the branch isn't parseable.
 */
function autoPrTitle(branchName: string, fallbackTitle: string): string {
  const m = /^i(\d+)-(.+)$/.exec(branchName);
  if (!m) return fallbackTitle;
  const slug = m[2]!;
  const intentNum = m[1]!;
  const words = slug.replace(/[-_]+/g, " ").trim();
  if (!words) return fallbackTitle;
  const capitalized = words.charAt(0).toUpperCase() + words.slice(1);
  return `${capitalized} (i${intentNum})`;
}
