// POST /org/repo/pulls/:number/merge — merge strategies: merge-commit | squash | rebase.

import { NextResponse } from "next/server";
import { requireWritableRepo, type Gate } from "@/server/authz";
import { and, eq, sql } from "drizzle-orm";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { db, withAdvisoryLock, repositories, pullRequests, branches, activities, intents, prApprovals, recordAudit, type DbSession } from "@forge/db";
import { repoGitDir, revParse } from "@forge/git";
import { dispatchWebhookEvent } from "@forge/jobs";
import { stopPullRequestPreviews } from "@/server/previews";

const exec = promisify(execFile);
type WritableGate = Extract<Gate, { ok: true }>;
type PullRequest = typeof pullRequests.$inferSelect;
type MergeStrategy = "merge" | "squash" | "rebase";

export async function POST(req: Request, { params }: { params: Promise<{ org: string; repo: string; number: string }> }) {
  const { org, repo, number } = await params;
  const num = Number(number);
  const body = (await req.json().catch(() => ({}))) as { strategy?: string };
  const strategy = body.strategy === "squash" || body.strategy === "rebase" ? body.strategy : "merge";

  const gate = await requireWritableRepo(org, repo);
  if (!gate.ok) return gate.response;

  const candidateRows = await db.select({ baseBranch: pullRequests.baseBranch }).from(pullRequests)
    .where(and(eq(pullRequests.repoId, gate.repo.repoId), eq(pullRequests.number, num)))
    .limit(1);
  const candidate = candidateRows[0];
  if (!candidate) return NextResponse.json({ error: "pr not found" }, { status: 404 });

  // Merge requests targeting the same base must use the same lock so one
  // merge cannot build from a stale base while another is advancing it.
  return withAdvisoryLock(gate.repo.repoId, `merge-base:${candidate.baseBranch}`, async (database) => {
    const prRows = await database.select().from(pullRequests)
      .where(and(eq(pullRequests.repoId, gate.repo.repoId), eq(pullRequests.number, num)))
      .limit(1);
    const pr = prRows[0];
    if (!pr) return NextResponse.json({ error: "pr not found" }, { status: 404 });
    if (pr.status !== "open") {
      return NextResponse.json({ error: `pull request is already ${pr.status}` }, { status: 409 });
    }
    return mergePullRequest({ org, repo, gate, pr, strategy, database });
  });
}

async function mergePullRequest({
  org,
  repo,
  gate,
  pr,
  strategy,
  database,
}: {
  org: string;
  repo: string;
  gate: WritableGate;
  pr: PullRequest;
  strategy: MergeStrategy;
  database: DbSession;
}): Promise<NextResponse> {
  const r = gate.repo;
  const user = gate.user;

  const protectionDenied = await checkBranchProtection(database, r.repoId, pr);
  if (protectionDenied) return protectionDenied;

  const gitDir = repoGitDir(org, repo);

  // Refuse refs that could be parsed as git options (defends argv injection).
  for (const ref of [pr.headBranch, pr.baseBranch]) {
    if (ref.startsWith("-") || ref.includes("..") || /[\r\n\0]/.test(ref)) {
      return NextResponse.json({ error: "invalid branch name" }, { status: 400 });
    }
  }

  const work = await mkdtemp(path.join(tmpdir(), "forge-merge-"));
  try {
    await exec("git", ["clone", "--quiet", gitDir, work]);
    await exec("git", ["-C", work, "fetch", "--quiet", gitDir, `refs/heads/${pr.headBranch}:refs/heads/${pr.headBranch}`]);
    // First PR of an empty repo: the base branch may not exist yet —
    // create it from the head (the merge IS the base's first commits).
    const headSha = pr.headSha ?? (await revParse(gitDir, pr.headBranch));
    const baseExists = Boolean(await exec("git", ["--git-dir", gitDir, "rev-parse", "--verify", "--quiet", `refs/heads/${pr.baseBranch}`]).then(() => true).catch(() => false));
    if (!baseExists) {
      await exec("git", ["-C", work, "branch", pr.baseBranch, pr.headBranch]);
    }
    await exec("git", ["-C", work, "checkout", "--quiet", pr.baseBranch]);

    const author = ["-c", "user.name=forge-bot", "-c", "user.email=bot@forge.dev"];
    let mergeSha: string;
    if (!baseExists) {
      // Missing-base merge: main was just created from the head — the
      // "merge" is the branch itself; nothing to combine or commit.
      mergeSha = headSha!;
    } else if (strategy === "squash") {
      await exec("git", ["-C", work, ...author, "merge", "--squash", `refs/heads/${pr.headBranch}`]);
      await exec("git", ["-C", work, ...author, "commit", "--quiet", "-m", `${pr.title} (#${pr.number})`]);
    } else if (strategy === "rebase") {
      await exec("git", ["-C", work, "checkout", "--quiet", pr.headBranch]);
      await exec("git", ["-C", work, ...author, "rebase", pr.baseBranch]);
      await exec("git", ["-C", work, "checkout", "--quiet", pr.baseBranch]);
      await exec("git", ["-C", work, ...author, "merge", "--ff-only", `refs/heads/${pr.headBranch}`]);
    } else {
      await exec("git", ["-C", work, ...author, "merge", "--no-ff", "-m", `Merge pull request #${pr.number}: ${pr.title}`, `refs/heads/${pr.headBranch}`]);
    }
    mergeSha = (await exec("git", ["-C", work, "rev-parse", "HEAD"])).stdout.trim();
    // Protection settings may change while Git prepares the merge. Recheck
    // under the same lock used by settings updates, and hold it through the
    // ref push and metadata commit so policy changes have a clear ordering.
    return await withAdvisoryLock(r.repoId, "branch-protection-config", async (policyDatabase) => {
      const latestProtectionDenied = await checkBranchProtection(policyDatabase, r.repoId, pr);
      if (latestProtectionDenied) return latestProtectionDenied;

      await exec("git", ["-C", work, "push", "--quiet", gitDir, `HEAD:refs/heads/${pr.baseBranch}`], {
        env: { ...process.env, FORGE_ALLOW_PROTECTED_BRANCH_PUSH: "1" },
      });

      const mergedAt = new Date(Math.max(Date.now(), pr.updatedAt.getTime() + 1));
      const [mergedPr] = await policyDatabase.update(pullRequests).set({
        status: "merged",
        mergedCommitSha: mergeSha,
        mergedAt,
        updatedAt: mergedAt,
      }).where(eq(pullRequests.id, pr.id))
        .returning({ status: pullRequests.status, updatedAt: pullRequests.updatedAt });
      if (!mergedPr) return NextResponse.json({ error: "pull request disappeared during merge" }, { status: 409 });
      await stopPullRequestPreviews(pr.id, policyDatabase);

      const baseSha = await revParse(gitDir, pr.baseBranch);
      if (baseSha) {
        await policyDatabase.update(branches)
        .set({ commitSha: baseSha, updatedAt: new Date() })
        .where(and(eq(branches.repoId, r.repoId), eq(branches.name, pr.baseBranch)));
      }

      await policyDatabase.insert(activities).values({
        repoId: r.repoId,
        userId: user.id,
        type: "pr_merged",
        data: { title: pr.title, number: pr.number, strategy },
      });

    // Close the loop: merged PR → its intent is done.
    if (pr.intentId) {
      await policyDatabase.update(intents).set({ status: "done", updatedAt: new Date() }).where(eq(intents.id, pr.intentId));
    }

    // "Fixes #n" auto-close: GitHub-style closing keywords in the PR
    // title or description resolve to open intents of this repo and are
    // marked done when the merge lands. Unknown/self references are
    // ignored silently.
    const closingKeywords = /\b(?:fix(?:e[sd])?|close[sd]?|resolve[sd]?|implements|fulfills?)\s+#(\d+)\b/gi;
    const closingText = `${pr.title}\n${pr.description ?? ""}`;
    const closedNumbers = new Set<number>();
    for (const m of closingText.matchAll(closingKeywords)) {
      const num = Number(m[1]);
      if (num === pr.number || closedNumbers.has(num)) continue;
      const target = (await policyDatabase
        .select({ id: intents.id })
        .from(intents)
        .where(and(
          eq(intents.repoId, r.repoId),
          eq(intents.number, num),
          sql`${intents.status} NOT IN ('done','closed')`,
        ))
        .limit(1))[0];
      if (target) {
        await policyDatabase.update(intents).set({ status: "done", updatedAt: new Date(), closedAt: new Date() }).where(eq(intents.id, target.id));
        await policyDatabase.insert(activities).values({
          repoId: r.repoId,
          userId: user.id,
          type: "intent_closed",
          data: { title: `#${num} via PR #${pr.number}`, number: num },
        });
        closedNumbers.add(num);
      }
    }

    // pr_merged webhook — never blocks the merge response.
    void dispatchWebhookEvent(r.repoId, {
      event: "pr_merged",
      repository: { org, name: repo, visibility: r.visibility },
      sender: { handle: user.handle, name: user.name },
      pullRequest: { number: pr.number, title: pr.title, base: pr.baseBranch, head: pr.headBranch, status: "merged" },
    }).catch(() => {});

      await recordAudit({ actorId: user.id, actorHandle: user.handle, action: "pr.merge", targetType: "pr", targetId: `${org}/${repo}#${pr.number}`, data: { strategy } }, policyDatabase);
      return NextResponse.json({
        ok: true,
        merged: mergeSha,
        strategy,
        status: mergedPr.status,
        statusVersion: mergedPr.updatedAt.toISOString(),
      });
    });
  } catch (err) {
    if (isBaseBranchPushConflict(err)) {
      return NextResponse.json({
        error: "The base branch advanced during this merge. Refresh the pull request, check for conflicts, and try again.",
      }, { status: 409 });
    }
    return NextResponse.json({ error: err instanceof Error ? err.message : "merge failed" }, { status: 500 });
  } finally {
    await rm(work, { recursive: true, force: true }).catch(() => {});
  }
}

async function checkBranchProtection(database: DbSession, repoId: number, pr: PullRequest): Promise<NextResponse | null> {
  const protectedRows = (await database.select({ protectedBranches: repositories.protectedBranches })
    .from(repositories).where(eq(repositories.id, repoId)).limit(1))[0];
  if (!(protectedRows?.protectedBranches ?? ["main"]).includes(pr.baseBranch)) return null;

  const reviews = await database.select({ state: prApprovals.state, userId: prApprovals.userId })
    .from(prApprovals).where(eq(prApprovals.prId, pr.id));
  const blocking = reviews.some((review) => review.state === "changes_requested");
  const approvals = reviews.filter((review) => review.state === "approved" && review.userId !== pr.authorId);
  if (blocking) {
    return NextResponse.json({ error: "changes were requested on this pull request" }, { status: 403 });
  }
  if (approvals.length === 0) {
    return NextResponse.json({ error: "merging into a protected branch requires at least one approving review" }, { status: 403 });
  }
  return null;
}

function isBaseBranchPushConflict(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const details = error as { message?: unknown; stderr?: unknown };
  const output = [details.message, details.stderr]
    .filter((value): value is string => typeof value === "string")
    .join("\n");
  return /non-fast-forward|fetch first|stale info|failed to update ref|cannot lock ref|incorrect old value provided/i.test(output);
}
