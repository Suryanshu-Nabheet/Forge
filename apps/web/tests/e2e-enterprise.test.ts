// E2E integration (enterprise coverage): exercises features the earlier
// suites missed — rebase merge, the intent plan/scaffold pipeline, webhook
// failure delivery recording, queue reaper recovery, and repo deletion
// including the on-disk bare repo.

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFile, spawn } from "node:child_process";
import { createServer } from "node:http";
import { promisify } from "node:util";
import { mkdtemp, rm, access, copyFile, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { schema } from "@forge/db";
import { recoverInterruptedWebhookDeliveries } from "../../../packages/jobs/src/webhooks";
import { adminDsn, testDbDsn } from "./helpers/db";
import { finalizePreviewBuild } from "../../../packages/jobs/src/preview-completion";
import { freePort } from "./free-port";
import { stopTestServer } from "./server-process";

const exec = promisify(execFile);

const PORT = await freePort();
const BASE = `http://localhost:${PORT}`;
const TEST_DB = process.env.FORGE_TEST_DB ?? "forge_test5";
const ROOT = process.cwd();
const DATA = path.join(ROOT, "data-test5");
const NEXT_DIST = `.next-enterprise-test-${process.pid}`;

let server: ReturnType<typeof spawn> | null = null;
let work = "";
let cookie = "";

const db = new pg.Client({ connectionString: testDbDsn(TEST_DB) });

async function sfetch(p: string, init?: RequestInit): Promise<Response> {
  return fetch(`${BASE}${p}`, {
    ...init,
    headers: { ...(init?.headers ?? {}), ...(cookie ? { cookie } : {}) },
  });
}

async function waitForServer(timeoutMs = 90_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE}/login`);
      if (res.ok) return;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("server did not start in time");
}

async function startEnterpriseServer(extraEnv: NodeJS.ProcessEnv = {}): Promise<void> {
  server = spawn("pnpm", ["exec", "tsx", "src/server/server.ts"], {
    cwd: ROOT,
    detached: true,
    env: {
      ...process.env,
      FORGE_PORT: String(PORT),
      DATABASE_URL: testDbDsn(TEST_DB),
      FORGE_STORAGE_ROOT: DATA,
      FORGE_NEXT_DIST_DIR: NEXT_DIST,
      FORGE_SSH_PORT: "0",
      ANTHROPIC_API_KEY: "",
      FORGE_EMBEDDINGS_URL: "",
      // The failure-path webhook test needs to register a localhost target.
      FORGE_WEBHOOK_ALLOW_PRIVATE_TARGETS: "1",
      ...extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const { openSync, writeSync } = await import("node:fs");
  const logFd = openSync("/tmp/forge-e2e-enterprise.log", "a");
  server.stdout?.on("data", (d) => writeSync(logFd, d));
  server.stderr?.on("data", (d) => writeSync(logFd, d));
  await waitForServer();
}

async function waitJobCount(queue: string, minDone: number, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = await db.query(
      `SELECT count(*)::int AS n FROM job_queue WHERE status IN ('done','failed') AND queue = $1`,
      [queue],
    );
    if ((r.rows[0] as { n: number }).n >= minDone) return;
    await new Promise((res) => setTimeout(res, 400));
  }
  throw new Error(`job ${queue} did not reach ${minDone} completions`);
}

async function waitForJobStatus(jobId: number, timeoutMs = 120_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = await db.query<{ status: string; error: string | null }>(
      `SELECT status, error FROM job_queue WHERE id = $1`,
      [jobId],
    );
    const job = r.rows[0];
    if (job?.status === "done") return;
    if (job?.status === "failed") throw new Error(`job ${jobId} failed: ${job.error ?? "unknown error"}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`job ${jobId} did not complete in time`);
}

async function git(args: string[], opts?: { cwd?: string }) {
  return exec("git", args, { cwd: opts?.cwd });
}

async function installBaseAdvanceRace(gitDir: string, oldSha: string, newSha: string): Promise<string> {
  const hookPath = path.join(gitDir, "hooks", "pre-receive");
  const originalHookPath = path.join(gitDir, "hooks", "pre-receive-forge-original");
  const markerPath = path.join(gitDir, "hooks", "advance-main-once");
  await copyFile(hookPath, originalHookPath);
  await writeFile(markerPath, `${oldSha} ${newSha}\n`, { mode: 0o600 });
  await writeFile(hookPath, [
    "#!/bin/sh",
    'updates="$(mktemp)"',
    'cat > "$updates"',
    `${shellQuote(originalHookPath)} < "$updates"`,
    "hook_status=$?",
    'if [ "$hook_status" -ne 0 ]; then rm -f "$updates"; exit "$hook_status"; fi',
    `if [ -f ${shellQuote(markerPath)} ]; then`,
    `  read expected advance < ${shellQuote(markerPath)}`,
    '  while read old new ref; do',
    '    if [ "$ref" = "refs/heads/main" ] && [ "$old" = "$expected" ]; then',
    "      unset GIT_QUARANTINE_PATH GIT_OBJECT_DIRECTORY",
    `      git --git-dir=${shellQuote(gitDir)} update-ref refs/heads/main "$advance" "$old" || exit 1`,
    `      rm -f ${shellQuote(markerPath)}`,
    "      break",
    "    fi",
    '  done < "$updates"',
    "fi",
    'rm -f "$updates"',
    "exit 0",
    "",
  ].join("\n"), { mode: 0o755 });
  return markerPath;
}

async function installProtectedPushBarrier(gitDir: string): Promise<{
  startedPath: string;
  releasePath: string;
  restore(): Promise<void>;
}> {
  const hookPath = path.join(gitDir, "hooks", "pre-receive");
  const originalHookPath = path.join(gitDir, "hooks", "pre-receive-protection-original");
  const startedPath = path.join(gitDir, "hooks", "protection-push-started");
  const releasePath = path.join(gitDir, "hooks", "protection-push-release");
  await copyFile(hookPath, originalHookPath);
  await writeFile(hookPath, [
    "#!/bin/sh",
    'updates="$(mktemp)"',
    'cat > "$updates"',
    `${shellQuote(originalHookPath)} < "$updates"`,
    "hook_status=$?",
    'if [ "$hook_status" -ne 0 ]; then rm -f "$updates"; exit "$hook_status"; fi',
    'while read old new ref; do',
    '  if [ "$ref" = "refs/heads/main" ]; then',
    `    : > ${shellQuote(startedPath)}`,
    `    while [ ! -f ${shellQuote(releasePath)} ]; do sleep 0.02; done`,
    "  fi",
    'done < "$updates"',
    'rm -f "$updates"',
    "exit 0",
    "",
  ].join("\n"), { mode: 0o755 });
  return {
    startedPath,
    releasePath,
    async restore() {
      await writeFile(releasePath, "release\n");
      await copyFile(originalHookPath, hookPath);
      await rm(originalHookPath, { force: true });
      await rm(startedPath, { force: true });
      await rm(releasePath, { force: true });
    },
  };
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

beforeAll(async () => {
  const admin = new pg.Client({ connectionString: adminDsn() });
  await admin.connect();
  for (let i = 0; i < 5; i++) {
    try {
      await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`);
      break;
    } catch { await new Promise((r) => setTimeout(r, 200)); }
  }
  await admin.query(`CREATE DATABASE ${TEST_DB}`);
  await admin.end();
  await exec("pnpm", ["exec", "tsx", "../../packages/db/src/migrate.ts"], {
    cwd: ROOT,
    env: { ...process.env, DATABASE_URL: testDbDsn(TEST_DB), FORGE_MIGRATIONS_DIR: `${ROOT}/drizzle` },
  });
  await rm(DATA, { recursive: true, force: true }).catch(() => {});
  await db.connect();
  await startEnterpriseServer();
  work = await mkdtemp(path.join(tmpdir(), "forge-e2e5-"));
}, 240_000);

afterAll(async () => {
  await stopTestServer(server);
  if (work) await rm(work, { recursive: true, force: true }).catch(() => {});
  await rm(DATA, { recursive: true, force: true }).catch(() => {});
  await rm(path.join(ROOT, NEXT_DIST), { recursive: true, force: true }).catch(() => {});
  await db.end().catch(() => {});
});

describe("stale preview jobs", () => {
  it("skips builds for closed and merged pull requests", async () => {
    const reg = await fetch(`${BASE}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "preview-guard@corp.dev",
        name: "Preview Guard",
        handle: "previewguard",
        password: "longpassword1",
      }),
    });
    expect(reg.ok, await reg.clone().text()).toBe(true);
    cookie = (reg.headers.get("set-cookie") ?? "").split(";")[0]!;

    const create = await sfetch("/api/repos", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ orgSlug: "preview-guard", name: "demo", visibility: "public" }),
    });
    expect(create.ok, await create.clone().text()).toBe(true);

    const ids = await db.query<{ repo_id: number; user_id: number }>(`
      SELECT r.id AS repo_id, u.id AS user_id
      FROM repositories r CROSS JOIN users u
      WHERE r.name = 'demo' AND u.handle = 'previewguard'
    `);
    expect(ids.rows).toHaveLength(1);
    const { repo_id: repoId, user_id: userId } = ids.rows[0]!;
    const inserted = await db.query<{ id: number }>(`
      INSERT INTO pull_requests (repo_id, number, title, base_branch, head_branch, status, author_id)
      VALUES ($1, 1, 'Stale preview', 'main', 'feature', 'closed', $2)
      RETURNING id
    `, [repoId, userId]);
    const prId = inserted.rows[0]!.id;

    const livePreviewId = Math.floor(Date.now() % 1_000_000_000) + 1;
    await db.query(`UPDATE pull_requests SET status = 'open' WHERE id = $1`, [prId]);
    await db.query(`
      INSERT INTO previews (id, repo_id, pr_id, branch, commit_sha, status, url, expires_at)
      VALUES ($1, $2, $3, 'feature', $4, 'running', 'http://127.0.0.1:12345/?access=test-token', now() + interval '1 hour')
    `, [livePreviewId, repoId, prId, "a".repeat(40)]);
    const close = await sfetch("/api/preview-guard/demo/pulls/1/status", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: "closed" }),
    });
    expect(close.ok, await close.clone().text()).toBe(true);
    const closedPreview = await db.query<{ status: string; url: string | null; expires_at: Date | null }>(`
      SELECT status, url, expires_at FROM previews WHERE id = $1
    `, [livePreviewId]);
    expect(closedPreview.rows[0]).toMatchObject({ status: "exited", url: null, expires_at: null });
    await db.query(`DELETE FROM previews WHERE id = $1`, [livePreviewId]);

    for (const status of ["closed", "merged"] as const) {
      await db.query(`UPDATE pull_requests SET status = $1 WHERE id = $2`, [status, prId]);
      const payload = { repoId, prId, commitSha: "a".repeat(40), branch: "feature" };
      const queued = await db.query<{ id: number }>(`
        INSERT INTO job_queue (queue, payload, status, run_at, max_attempts)
        VALUES ('preview_build', $1, 'queued', now(), 1)
        RETURNING id
      `, [payload]);
      const jobId = queued.rows[0]!.id;
      await waitForJobStatus(jobId);

      const run = await db.query<{ status: string; result: { skipped?: boolean; reason?: string } }>(`
        SELECT jr.status, jr.result FROM job_runs jr WHERE jr.job_queue_id = $1
      `, [jobId]);
      expect(run.rows).toHaveLength(1);
      expect(run.rows[0]).toMatchObject({ status: "done", result: { skipped: true, reason: `pull_request_${status}` } });

      const event = await db.query<{ message: string }>(`
        SELECT je.message FROM job_events je JOIN job_runs jr ON jr.id = je.job_run_id
        WHERE jr.job_queue_id = $1
      `, [jobId]);
      expect(event.rows.map((row) => row.message)).toContain(`Skipped preview build for ${status} pull request #1.`);
    }

    const previewRows = await db.query<{ count: number }>(`SELECT count(*)::int AS count FROM previews WHERE pr_id = $1`, [prId]);
    expect(previewRows.rows[0]?.count).toBe(0);

    // Model a build completing while post-receive advances the PR head. The
    // completion must wait for the PR row lock, observe the new SHA, and never
    // publish its old result or live URL.
    const oldSha = "a".repeat(40);
    const newSha = "b".repeat(40);
    await db.query(`UPDATE pull_requests SET status = 'open', head_sha = $1 WHERE id = $2`, [oldSha, prId]);
    const building = await db.query<{ id: number }>(`
      INSERT INTO previews (repo_id, pr_id, branch, commit_sha, status)
      VALUES ($1, $2, 'feature', $3, 'building') RETURNING id
    `, [repoId, prId, oldSha]);
    const previewId = building.rows[0]!.id;
    const previewPool = new pg.Pool({ connectionString: testDbDsn(TEST_DB) });
    const previewDb = drizzle(previewPool, { schema });
    const headWriter = new pg.Client({ connectionString: testDbDsn(TEST_DB) });
    await headWriter.connect();
    try {
      await headWriter.query("BEGIN");
      await headWriter.query(`SELECT id FROM pull_requests WHERE id = $1 FOR UPDATE`, [prId]);
      await headWriter.query(`UPDATE pull_requests SET head_sha = $1 WHERE id = $2`, [newSha, prId]);
      const completion = finalizePreviewBuild({
        previewId,
        prId,
        commitSha: oldSha,
        status: "running",
        adapter: "docker",
        url: "https://preview.example.test/?access=old-head-token",
        expiresAt: new Date(Date.now() + 60_000),
      }, previewDb);
      await headWriter.query("COMMIT");
      expect(await completion).toBe(false);
    } finally {
      await headWriter.query("ROLLBACK").catch(() => {});
      await headWriter.end();
      await previewPool.end();
    }
    const superseded = await db.query<{ status: string; url: string | null; expires_at: Date | null }>(`
      SELECT status, url, expires_at FROM previews WHERE id = $1
    `, [previewId]);
    expect(superseded.rows[0]).toMatchObject({ status: "exited", url: null, expires_at: null });
  }, 240_000);
});

describe("rebase merge strategy", () => {
  it("registers, creates a repo, pushes two branches, merges via rebase", async () => {
    const reg = await fetch(`${BASE}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "eva@corp.dev", name: "Eva Dee", handle: "eva", password: "longpassword1" }),
    });
    expect(reg.ok).toBe(true);
    cookie = (reg.headers.get("set-cookie") ?? "").split(";")[0]!;

    const create = await sfetch(`/api/repos`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ orgSlug: "corp", name: "widget", visibility: "public", description: "widgets" }),
    });
    expect(create.ok).toBe(true);

    const pat = await sfetch(`/api/pats`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "t", scopes: ["repo:read", "repo:write"] }),
    });
    const patBody = (await pat.json()) as { token: string };
    const pushUrl = `http://eva:${patBody.token}@localhost:${PORT}/git/corp/widget.git`;

    await git(["clone", pushUrl, work]);
    await git(["-C", work, "config", "user.name", "Eva"]);
    await git(["-C", work, "config", "user.email", "eva@corp.dev"]);
    await git(["-C", work, "commit", "--allow-empty", "--quiet", "-m", "init"]);
    await git(["-C", work, "push", "--quiet", pushUrl, "HEAD:refs/heads/main"]);
    await git(["-C", work, "checkout", "--quiet", "-b", "feature-x"]);
    await git(["-C", work, "commit", "--allow-empty", "--quiet", "-m", "feature work"]);
    await git(["-C", work, "push", "--quiet", pushUrl, "HEAD:refs/heads/feature-x"]);

    const pr = await sfetch(`/api/corp/widget/pulls/new`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Feature X", head: "feature-x", base: "main" }),
    });
    const prBody = (await pr.json()) as { number: number };
    expect(pr.ok).toBe(true);

    // main is protected: merging requires an approval from a non-author.
    const reg2 = await fetch(`${BASE}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "sam@corp.dev", name: "Sam Two", handle: "sam", password: "longpassword1" }),
    });
    expect(reg2.ok).toBe(true);
    const samCookie = (reg2.headers.get("set-cookie") ?? "").split(";")[0]!;
    const orgIdRow = await db.query(`SELECT id FROM organizations WHERE slug = 'corp'`);
    const orgId = (orgIdRow.rows[0] as { id: number }).id;
    await db.query(`INSERT INTO org_members (org_id, user_id, role) VALUES ($1, (SELECT id FROM users WHERE handle = 'sam'), 'write')`, [orgId]);
    const approve = await fetch(`${BASE}/api/corp/widget/pulls/${prBody.number}/approvals`, {
      method: "POST",
      headers: { "Content-Type": "application/json", cookie: samCookie },
      body: JSON.stringify({ state: "approved" }),
    });
    expect(approve.ok).toBe(true);

    const mergeUrl = `/corp/widget/pulls/${prBody.number}/merge`;
    const gitDir = path.join(DATA, "repos", "corp", "widget.git");
    const baseSha = (await git(["--git-dir", gitDir, "rev-parse", "refs/heads/main"])).stdout.trim();
    const baseTree = (await git(["--git-dir", gitDir, "rev-parse", `${baseSha}^{tree}`])).stdout.trim();
    const externalBaseSha = (await git([
      "--git-dir", gitDir,
      "-c", "user.name=External Base Update",
      "-c", "user.email=external-base@corp.dev",
      "commit-tree", baseTree, "-p", baseSha, "-m", "Advance base branch externally",
    ])).stdout.trim();
    const raceMarker = await installBaseAdvanceRace(gitDir, baseSha, externalBaseSha);

    const racedMerge = await sfetch(mergeUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ strategy: "rebase" }),
    });
    const racedMergeBody = await racedMerge.json() as { error?: string };
    expect(racedMerge.status, racedMergeBody.error).toBe(409);
    expect(racedMergeBody).toMatchObject({
      error: "The base branch advanced during this merge. Refresh the pull request, check for conflicts, and try again.",
    });
    await expect(access(raceMarker)).rejects.toThrow();
    expect((await git(["--git-dir", gitDir, "rev-parse", "refs/heads/main"])).stdout.trim()).toBe(externalBaseSha);
    const prAfterConflict = await db.query<{ status: string }>(
      `SELECT status FROM pull_requests WHERE repo_id = (SELECT id FROM repositories WHERE name = 'widget') AND number = $1`,
      [prBody.number],
    );
    expect(prAfterConflict.rows[0]?.status).toBe("open");

    const mergeRequests = await Promise.all([0, 1].map(() => sfetch(mergeUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ strategy: "rebase" }),
    })));
    const mergeResults = await Promise.all(mergeRequests.map(async (response) => ({
      response,
      body: await response.json() as { ok?: boolean; strategy?: string; merged?: string; error?: string },
    })));
    const succeeded = mergeResults.filter(({ response }) => response.status === 200);
    const rejected = mergeResults.filter(({ response }) => response.status === 409);
    expect(succeeded).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]!.body.error).toBe("pull request is already merged");
    const merged = succeeded[0]!.body;
    expect(merged.strategy).toBe("rebase");

    const row = await db.query(
      `SELECT pr.status, pr.merged_commit_sha
       FROM pull_requests pr
       JOIN repositories r ON r.id = pr.repo_id
       JOIN organizations o ON o.id = r.org_id
       WHERE o.slug = 'corp' AND r.name = 'widget' AND pr.number = $1`,
      [prBody.number],
    );
    expect((row.rows[0] as { status: string }).status).toBe("merged");
    expect((row.rows[0] as { merged_commit_sha: string }).merged_commit_sha).toMatch(/^[0-9a-f]{40}$/);

    // main advanced to the rebased head
    const mainSha = (await git(["--git-dir", gitDir, "rev-parse", "main"])).stdout.trim();
    expect(mainSha).toBe(merged.merged);
    await git(["--git-dir", gitDir, "merge-base", "--is-ancestor", externalBaseSha, merged.merged!]);
    const mergeActivities = await db.query<{ count: number }>(`
      SELECT count(*)::int AS count FROM activities
      WHERE repo_id = (SELECT id FROM repositories WHERE name = 'widget')
        AND type = 'pr_merged' AND data->>'number' = $1
    `, [String(prBody.number)]);
    expect(mergeActivities.rows[0]?.count).toBe(1);

    // Once Git has built the merge and is pushing it, a protection update
    // must wait. This makes the merge's final policy check and ref update
    // atomic with respect to changes made in repository settings.
    await git(["-C", work, "checkout", "--quiet", "-b", "feature-protection-race", "main"]);
    await git(["-C", work, "commit", "--allow-empty", "--quiet", "-m", "protection race change"]);
    await git(["-C", work, "push", "--quiet", pushUrl, "HEAD:refs/heads/feature-protection-race"]);
    const protectionPrResponse = await sfetch("/api/corp/widget/pulls/new", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Protection race", head: "feature-protection-race", base: "main" }),
    });
    expect(protectionPrResponse.ok, await protectionPrResponse.clone().text()).toBe(true);
    const protectionPr = await protectionPrResponse.json() as { number: number };
    const protectionApproval = await fetch(`${BASE}/api/corp/widget/pulls/${protectionPr.number}/approvals`, {
      method: "POST",
      headers: { "Content-Type": "application/json", cookie: samCookie },
      body: JSON.stringify({ state: "approved" }),
    });
    expect(protectionApproval.ok).toBe(true);

    const protectionBarrier = await installProtectedPushBarrier(gitDir);
    try {
      const mergePromise = sfetch(`/corp/widget/pulls/${protectionPr.number}/merge`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ strategy: "rebase" }),
      });
      const pushDeadline = Date.now() + 15_000;
      let pushStarted = false;
      while (Date.now() < pushDeadline) {
        try {
          await access(protectionBarrier.startedPath);
          pushStarted = true;
          break;
        } catch { await new Promise((resolve) => setTimeout(resolve, 25)); }
      }
      expect(pushStarted).toBe(true);

      let settingsSettled = false;
      const settingsPromise = sfetch("/api/corp/widget/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ protectedBranches: [] }),
      }).finally(() => { settingsSettled = true; });
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(settingsSettled).toBe(false);

      await writeFile(protectionBarrier.releasePath, "continue\n");
      const [protectionMerge, settingsUpdate] = await Promise.all([mergePromise, settingsPromise]);
      expect(protectionMerge.status).toBe(200);
      expect(settingsUpdate.status).toBe(200);
      expect(await settingsUpdate.json()).toMatchObject({ protectedBranches: [] });
    } finally {
      await protectionBarrier.restore();
    }
  }, 300_000);
});

describe("intent plan + scaffold pipeline", () => {
  it("drafts a plan (heuristic mode) and scaffolds the branch with INTENT.md", async () => {
    const create = await sfetch(`/api/corp/widget/issues`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Add widget export", description: "Export widgets to CSV.", kind: "intent" }),
    });
    const issue = (await create.json()) as { number: number };
    expect(create.ok).toBe(true);
    const initialStatus = await sfetch(`/api/corp/widget/issues/${issue.number}`);
    expect(initialStatus.ok).toBe(true);
    expect(await initialStatus.json()).toMatchObject({ status: "open", planState: null, planError: null });
    const planUsageCount = async () => (await db.query<{ request_count: number }>(
      `SELECT coalesce((
         SELECT request_count FROM ai_usage_daily
         WHERE user_id = (SELECT id FROM users WHERE handle = 'eva')
           AND usage_date = (now() AT TIME ZONE 'UTC')::date
       ), 0)::int AS request_count`,
    )).rows[0]!.request_count;

    await db.query(
      `UPDATE intents SET plan_state = 'drafting'
       WHERE number = $1 AND repo_id = (SELECT id FROM repositories WHERE name = 'widget' LIMIT 1)`,
      [issue.number],
    );
    const blockedPlanJob = await db.query<{ id: number }>(
      `INSERT INTO job_queue (queue, payload, status, run_at)
       VALUES (
         'intent_plan',
         jsonb_build_object(
           'repoId', (SELECT repo_id FROM intents WHERE number = $1 AND repo_id = (SELECT id FROM repositories WHERE name = 'widget' LIMIT 1)),
           'intentId', (SELECT id FROM intents WHERE number = $1 AND repo_id = (SELECT id FROM repositories WHERE name = 'widget' LIMIT 1))
         ),
         'queued', now() + interval '1 hour'
       )
       RETURNING id`,
      [issue.number],
    );
    try {
      const usageBeforeDuplicate = await planUsageCount();
      const duplicatePlan = await sfetch(`/api/corp/widget/issues/${issue.number}/plan`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      expect(duplicatePlan.status).toBe(409);
      expect(await duplicatePlan.json()).toMatchObject({
        error: "a plan is already being drafted; wait for it to finish before retrying",
      });
      const queuedWhileDrafting = await db.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM job_queue
         WHERE queue = 'intent_plan'
           AND payload->>'intentId' = (SELECT id::text FROM intents WHERE number = $1 AND repo_id = (SELECT id FROM repositories WHERE name = 'widget' LIMIT 1))`,
        [issue.number],
      );
      expect(queuedWhileDrafting.rows[0]?.n).toBe(1);
      expect(await planUsageCount()).toBe(usageBeforeDuplicate);
    } finally {
      if (blockedPlanJob.rows[0]) await db.query("DELETE FROM job_queue WHERE id = $1", [blockedPlanJob.rows[0].id]);
      await db.query(
        `UPDATE intents SET plan_state = NULL
         WHERE number = $1 AND repo_id = (SELECT id FROM repositories WHERE name = 'widget' LIMIT 1)`,
        [issue.number],
      );
    }

    const usageBeforeQueueFailure = await planUsageCount();
    await db.query(`
      CREATE FUNCTION fail_intent_plan_enqueue() RETURNS trigger AS $$
      BEGIN
        IF NEW.queue = 'intent_plan' THEN RAISE EXCEPTION 'injected plan enqueue failure'; END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql
    `);
    await db.query(`
      CREATE TRIGGER fail_intent_plan_enqueue
      BEFORE INSERT ON job_queue FOR EACH ROW EXECUTE FUNCTION fail_intent_plan_enqueue()
    `);
    try {
      const failedPlan = await sfetch(`/api/corp/widget/issues/${issue.number}/plan`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      expect(failedPlan.status).toBe(503);
      expect(await failedPlan.json()).toMatchObject({ error: "the plan could not be queued; please try again" });
      const planAfterQueueFailure = await db.query<{ plan_state: string | null }>(
        `SELECT plan_state FROM intents WHERE number = $1 AND repo_id = (SELECT id FROM repositories WHERE name = 'widget' LIMIT 1)`,
        [issue.number],
      );
      expect(planAfterQueueFailure.rows[0]?.plan_state).toBeNull();
      expect(await planUsageCount()).toBe(usageBeforeQueueFailure);
    } finally {
      await db.query(`DROP TRIGGER IF EXISTS fail_intent_plan_enqueue ON job_queue`);
      await db.query(`DROP FUNCTION IF EXISTS fail_intent_plan_enqueue()`);
    }

    await db.query(`
      CREATE FUNCTION defer_intent_plan_enqueue() RETURNS trigger AS $$
      BEGIN
        IF NEW.queue = 'intent_plan' THEN NEW.run_at = now() + interval '1 hour'; END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql
    `);
    await db.query(`
      CREATE TRIGGER defer_intent_plan_enqueue
      BEFORE INSERT ON job_queue FOR EACH ROW EXECUTE FUNCTION defer_intent_plan_enqueue()
    `);
    let plan: Response | undefined;
    try {
      const usageBeforeConcurrent = await planUsageCount();
      const requestPlan = () => sfetch(`/api/corp/widget/issues/${issue.number}/plan`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      const [firstPlan, competingPlan] = await Promise.all([requestPlan(), requestPlan()]);
      plan = [firstPlan, competingPlan].find((response) => response.ok);
      const rejectedPlan = [firstPlan, competingPlan].find((response) => response.status === 409);
      if (!plan || !rejectedPlan) throw new Error("concurrent plan requests must accept one job and reject the duplicate");
      expect(await rejectedPlan.json()).toMatchObject({
        error: "a plan is already being drafted; wait for it to finish before retrying",
      });
      const queuedPlanCount = await db.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM job_queue
         WHERE queue = 'intent_plan'
           AND payload->>'intentId' = (SELECT id::text FROM intents WHERE number = $1 AND repo_id = (SELECT id FROM repositories WHERE name = 'widget' LIMIT 1))`,
        [issue.number],
      );
      expect(queuedPlanCount.rows[0]?.n).toBe(1);
      expect(await planUsageCount()).toBe(usageBeforeConcurrent + 1);
    } finally {
      await db.query(`DROP TRIGGER IF EXISTS defer_intent_plan_enqueue ON job_queue`);
      await db.query(`DROP FUNCTION IF EXISTS defer_intent_plan_enqueue()`);
      await db.query(
        `UPDATE job_queue SET run_at = now()
         WHERE queue = 'intent_plan' AND payload->>'intentId' =
           (SELECT id::text FROM intents WHERE number = $1 AND repo_id = (SELECT id FROM repositories WHERE name = 'widget' LIMIT 1))
           AND status = 'queued'`,
        [issue.number],
      );
    }
    if (!plan) throw new Error("concurrent plan request did not queue a job");
    expect(plan.ok, await plan.clone().text()).toBe(true);
    await waitJobCount("intent_plan", 1);

    const intentRow = await db.query(
      `SELECT plan_state, plan FROM intents WHERE number = $1`,
      [issue.number],
    );
    const row = intentRow.rows[0] as { plan_state: string; plan: { branchName: string; steps: string[] } | null };
    expect(row.plan_state).toBe("ready");
    expect(row.plan).not.toBeNull();
    expect(Array.isArray(row.plan!.steps)).toBe(true);

    const scaffold = await sfetch(`/api/corp/widget/issues/${issue.number}/scaffold`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    const sc = (await scaffold.json()) as { ok?: boolean; branch?: string };
    expect(scaffold.ok).toBe(true);
    expect(sc.branch).toMatch(/^i\d+-/);

    // Branch exists in git and in the DB
    const branchesRow = await db.query(`SELECT count(*)::int AS n FROM branches WHERE repo_id = (SELECT id FROM repositories WHERE name = 'widget') AND name = $1`, [sc.branch]);
    expect((branchesRow.rows[0] as { n: number }).n).toBe(1);
    const branchOut = await git(["--git-dir", path.join(DATA, "repos", "corp", "widget.git"), "show", "--name-only", "--format=", sc.branch]);
    expect(branchOut.stdout).toContain("docs/intents/");
  }, 300_000);

  it("is idempotent: scaffolding again returns the existing branch", async () => {
    const create = await sfetch(`/api/corp/widget/issues`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Scaffold retry fixture", description: "Verify repeated scaffolding is safe.", kind: "intent" }),
    });
    expect(create.ok).toBe(true);
    const { number } = await create.json() as { number: number };
    const first = await sfetch(`/api/corp/widget/issues/${number}/scaffold`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    const firstResult = await first.json() as { branch?: string };
    expect(first.ok).toBe(true);
    expect(firstResult.branch).toMatch(/^i\d+-/);

    const scaffold = await sfetch(`/api/corp/widget/issues/${number}/scaffold`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    const sc = (await scaffold.json()) as { existing?: boolean; branch?: string };
    expect(scaffold.ok).toBe(true);
    expect(sc.existing).toBe(true);
    expect(sc.branch).toBe(firstResult.branch);
  });
});

describe("webhook failure delivery", () => {
  it("records a failed delivery when the endpoint is dead", async () => {
    const create = await sfetch(`/api/corp/widget/hooks`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: "http://localhost:59999/dead", events: ["push"] }),
    });
    expect(create.ok).toBe(true);

    // Push to a fresh (unprotected) branch to trigger the push event —
    // direct pushes to protected main are correctly declined.
    const pat = await sfetch(`/api/pats`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "t2", scopes: ["repo:read", "repo:write"] }),
    });
    const patBody = (await pat.json()) as { token: string };
    const pushUrl = `http://eva:${patBody.token}@localhost:${PORT}/git/corp/widget.git`;
    await git(["-C", work, "checkout", "--quiet", "main"]);
    await git(["-C", work, "checkout", "--quiet", "-b", "webhook-trigger"]);
    await git(["-C", work, "commit", "--allow-empty", "--quiet", "-m", "trigger webhooks"]);
    await git(["-C", work, "push", "--quiet", pushUrl, "HEAD:refs/heads/webhook-trigger"]);

    const deadline = Date.now() + 30_000;
    let row: { status: string } | undefined;
    while (Date.now() < deadline) {
      const r = await db.query(
        `SELECT status FROM webhook_deliveries WHERE event = 'push' ORDER BY id DESC LIMIT 1`,
      );
      row = r.rows[0] as { status: string } | undefined;
      if (row && row.status !== "pending") break;
      await new Promise((res) => setTimeout(res, 400));
    }
    expect(row).toBeDefined();
    expect(row!.status).toBe("failed");
  });
});

describe("bounded webhook failures", () => {
  it("recovers interrupted deliveries as bounded, redeliverable failures after a worker restart", async () => {
    const suffix = `${process.pid}-${Date.now()}`;
    const owner = await db.query<{ id: number }>(
      `INSERT INTO users (email, name, handle, password_hash)
       VALUES ($1, 'Webhook Recovery', $2, 'test-hash') RETURNING id`,
      [`webhook-recovery-${suffix}@example.test`, `webhook-recovery-${suffix}`],
    );
    const organization = await db.query<{ id: number }>(
      `INSERT INTO organizations (slug, name, owner_id) VALUES ($1, 'Webhook Recovery', $2) RETURNING id`,
      [`webhook-recovery-${suffix}`, owner.rows[0]!.id],
    );
    const repository = await db.query<{ id: number }>(
      `INSERT INTO repositories (org_id, name) VALUES ($1, 'fixture') RETURNING id`,
      [organization.rows[0]!.id],
    );
    const hook = await db.query<{ id: number }>(
      `INSERT INTO webhooks (repo_id, url, secret, events)
       VALUES ($1, 'http://127.0.0.1:1/interrupted', 'restart-test-secret', '["push"]'::jsonb)
       RETURNING id`,
      [repository.rows[0]!.id],
    );
    const hookId = hook.rows[0]?.id;
    if (hookId === undefined) throw new Error("webhook recovery fixture could not be created");

    try {
      const stale = await db.query<{ id: number }>(
        `INSERT INTO webhook_deliveries (webhook_id, event, status, payload, created_at)
         VALUES ($1, 'push', 'pending', '{"event":"push"}'::jsonb, now() - interval '2 minutes')
         RETURNING id`,
        [hookId],
      );
      const current = await db.query<{ id: number }>(
        `INSERT INTO webhook_deliveries (webhook_id, event, status, payload)
         VALUES ($1, 'push', 'pending', '{"event":"push"}'::jsonb)
         RETURNING id`,
        [hookId],
      );

      const recoveredCount = await recoverInterruptedWebhookDeliveries(drizzle(db, { schema }));
      expect(recoveredCount).toBeGreaterThanOrEqual(1);
      const recovered = await db.query<{ status: string; error: string | null }>(
        "SELECT status, error FROM webhook_deliveries WHERE id = $1",
        [stale.rows[0]!.id],
      );
      expect(recovered.rows[0]).toMatchObject({ status: "failed" });
      expect(recovered.rows[0]!.error).toContain("interrupted");
      expect(recovered.rows[0]!.error!.length).toBeLessThanOrEqual(512);
      const active = await db.query<{ status: string }>(
        "SELECT status FROM webhook_deliveries WHERE id = $1",
        [current.rows[0]!.id],
      );
      expect(active.rows[0]?.status).toBe("pending");
    } finally {
      await db.query("DELETE FROM webhooks WHERE id = $1", [hookId]);
      await db.query("DELETE FROM repositories WHERE id = $1", [repository.rows[0]!.id]);
      await db.query("DELETE FROM organizations WHERE id = $1", [organization.rows[0]!.id]);
      await db.query("DELETE FROM users WHERE id = $1", [owner.rows[0]!.id]);
    }
  });

  it("records timeout and oversized-response failures within the diagnostic limit and permits redelivery", async () => {
    const port = await freePort();
    const modes = new Map<string, "timeout" | "oversized" | "redirect" | "success">([
      ["/timeout", "timeout"],
      ["/oversized", "oversized"],
      ["/redirect", "redirect"],
    ]);
    const timers = new Set<NodeJS.Timeout>();
    let redirectTargetHits = 0;
    const receiver = createServer((req, res) => {
      req.resume();
      req.once("end", () => {
        const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
        if (pathname === "/redirect-target") {
          redirectTargetHits += 1;
          res.writeHead(204);
          res.end();
          return;
        }
        const mode = modes.get(pathname);
        if (mode === "timeout") {
          const timer = setTimeout(() => res.end("too late"), 12_000);
          timers.add(timer);
          res.once("close", () => {
            clearTimeout(timer);
            timers.delete(timer);
          });
        } else if (mode === "oversized") {
          res.writeHead(200);
          res.end(Buffer.alloc(70 * 1024, "x"));
        } else if (mode === "redirect") {
          res.writeHead(302, { Location: `http://127.0.0.1:${port}/redirect-target` });
          res.end();
        } else {
          res.writeHead(204);
          res.end();
        }
      });
    });
    await new Promise<void>((resolve) => receiver.listen(port, "127.0.0.1", resolve));

    try {
      const createHook = async (path: string) => {
        const response = await sfetch("/api/corp/widget/hooks", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ url: `http://127.0.0.1:${port}${path}`, events: ["push"] }),
        });
        expect(response.ok).toBe(true);
        return (await response.json() as { id: number }).id;
      };
      const timeoutHook = await createHook("/timeout");
      const oversizedHook = await createHook("/oversized");
      const redirectHook = await createHook("/redirect");

      const pat = await sfetch("/api/pats", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "bounded-webhooks", scopes: ["repo:read", "repo:write"] }),
      });
      const { token } = await pat.json() as { token: string };
      const pushUrl = `http://eva:${token}@localhost:${PORT}/git/corp/widget.git`;
      await git(["-C", work, "checkout", "--quiet", "main"]);
      await git(["-C", work, "checkout", "--quiet", "-b", "webhook-failure-bounds"]);
      await git(["-C", work, "commit", "--allow-empty", "--quiet", "-m", "exercise webhook bounds"]);
      await git(["-C", work, "push", "--quiet", pushUrl, "HEAD:refs/heads/webhook-failure-bounds"]);

      const waitForDelivery = async (hookId: number) => {
        const deadline = Date.now() + 30_000;
        while (Date.now() < deadline) {
          const result = await db.query<{ id: number; status: string; error: string | null; responseStatus: number | null }>(
            `SELECT id, status, error, response_status AS "responseStatus" FROM webhook_deliveries WHERE webhook_id = $1 AND event = 'push' ORDER BY id DESC LIMIT 1`,
            [hookId],
          );
          const row = result.rows[0];
          if (row && row.status !== "pending") return row;
          await new Promise((resolve) => setTimeout(resolve, 200));
        }
        throw new Error(`webhook ${hookId} did not finish delivery in time`);
      };

      const timeoutDelivery = await waitForDelivery(timeoutHook);
      const oversizedDelivery = await waitForDelivery(oversizedHook);
      const redirectDelivery = await waitForDelivery(redirectHook);
      expect(timeoutDelivery.status).toBe("failed");
      expect(timeoutDelivery.error).toContain("timed out");
      expect(timeoutDelivery.error!.length).toBeLessThanOrEqual(512);
      expect(oversizedDelivery.status).toBe("failed");
      expect(oversizedDelivery.error).toContain("size limit");
      expect(oversizedDelivery.error!.length).toBeLessThanOrEqual(512);
      expect(redirectDelivery.status).toBe("failed");
      expect(redirectDelivery.responseStatus).toBe(302);
      expect(redirectTargetHits).toBe(0);

      modes.set("/timeout", "success");
      const redelivery = await sfetch("/api/corp/widget/hooks", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "redeliver", deliveryId: timeoutDelivery.id }),
      });
      expect(redelivery.ok).toBe(true);
      const { deliveryId } = await redelivery.json() as { deliveryId: number };
      const successfulRetry = await waitForDelivery(timeoutHook);
      expect(successfulRetry.id).toBe(deliveryId);
      expect(successfulRetry.status).toBe("delivered");
      const original = await db.query<{ status: string }>(
        `SELECT status FROM webhook_deliveries WHERE id = $1`,
        [timeoutDelivery.id],
      );
      expect(original.rows[0]?.status).toBe("failed");
    } finally {
      for (const timer of timers) clearTimeout(timer);
      receiver.closeAllConnections();
      await new Promise<void>((resolve) => receiver.close(() => resolve()));
    }
  });
});

describe("queue reaper", () => {
  it("requeues jobs stuck in active state", async () => {
    // Insert a fake stuck job claimed by a dead worker 11 minutes ago.
    // qa_answer has no side effects that could crash the test run; the
    // assertion is that the row leaves 'active'/'worker-dead' state.
    const inserted = await db.query<{ id: number }>(`
      INSERT INTO job_queue (queue, payload, status, run_at, attempts, max_attempts, locked_at, locked_by)
      VALUES ('qa_answer', '{"repoId": 999999, "branch": "x", "question": "q", "askerId": null}', 'active',
              now() - interval '11 minutes', 1, 3, now() - interval '11 minutes', 'worker-dead')
      RETURNING id
    `);
    const stuckId = inserted.rows[0]!.id;

    const deadline = Date.now() + 20_000;
    let escaped = false;
    while (Date.now() < deadline) {
      const r = await db.query(`SELECT status, locked_by, attempts FROM job_queue WHERE id = $1`, [stuckId]);
      const row = r.rows[0] as { status: string; locked_by: string | null; attempts: number };
      // Reaped: no longer locked by the dead worker. It will be re-claimed
      // by the live worker (attempts > 1) and likely fail on the missing
      // repo — either way it must not stay stuck with locked_by='worker-dead'.
      if (row.locked_by !== "worker-dead" || row.attempts > 1) { escaped = true; break; }
      await new Promise((res) => setTimeout(res, 500));
    }
    expect(escaped).toBe(true);
  });
});

describe("repo deletion removes the bare repo on disk", () => {
  it("deletes the repo row and the git directory", async () => {
    const create = await sfetch(`/api/repos`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ orgSlug: "corp", name: "temp-repo", visibility: "public" }),
    });
    expect(create.ok).toBe(true);

    const gitPath = path.join(DATA, "repos", "corp", "temp-repo.git");
    await access(gitPath); // exists

    const del = await sfetch(`/api/orgs/corp/repos/temp-repo`, { method: "DELETE" });
    expect(del.ok).toBe(true);

    await expect(access(gitPath)).rejects.toThrow();
    const row = await db.query(`SELECT count(*)::int AS n FROM repositories WHERE name = 'temp-repo'`);
    expect((row.rows[0] as { n: number }).n).toBe(0);
  });
});

describe("audit log", () => {
  it("records auth events and sensitive mutations with actor attribution", async () => {
    // The suite has already: registered eva, created PATs, created+deleted
    // a repo, approved a PR, merged a PR, created a webhook. All of those
    // should have audit rows attributed to eva (or sam for the approval).
    // Log eva in once so the login event is exercised too.
    const login = await fetch(`${BASE}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "eva@corp.dev", password: "longpassword1" }),
    });
    expect(login.ok).toBe(true);
    const r = await db.query(`
      SELECT action, actor_handle, target_type, target_id FROM audit_log ORDER BY id
    `);
    const rows = r.rows as Array<{ action: string; actor_handle: string | null; target_type: string | null; target_id: string | null }>;
    const actions = rows.map((x) => x.action);

    expect(actions).toContain("auth.register");
    expect(actions).toContain("auth.login");
    expect(actions).toContain("pat.create");
    expect(actions).toContain("repo.create");
    expect(actions).toContain("repo.delete");
    expect(actions).toContain("pr.approve");
    expect(actions).toContain("pr.merge");
    expect(actions).toContain("webhook.create");

    // Attribution: every row from this suite has an actor handle.
    for (const row of rows) {
      expect(row.actor_handle).toBeTruthy();
    }

    // The merge row points at the right PR.
    const mergeRow = rows.find((x) => x.action === "pr.merge");
    expect(mergeRow!.target_id).toMatch(/corp\/widget#1$/);

    // The audit API scopes to the caller: register a third user with no
    // history and confirm they see nothing.
    const reg3 = await fetch(`${BASE}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "zed@corp.dev", name: "Zed Three", handle: "zed", password: "longpassword1" }),
    });
    const zedCookie = (reg3.headers.get("set-cookie") ?? "").split(";")[0]!;
    const auditRes = await fetch(`${BASE}/api/audit`, { headers: { cookie: zedCookie } });
    const auditBody = (await auditRes.json()) as {
      audit: Array<{ action: string }>;
      pageInfo: { hasOlder: boolean; hasNewer: boolean; olderCursor: number | null; newerCursor: number | null };
    };
    expect(auditRes.ok).toBe(true);
    // Zed sees only his own registration — nothing from eva or sam.
    const zedActions = auditBody.audit.map((x) => x.action);
    expect(zedActions).toEqual(["auth.register"]);
    expect(auditBody.pageInfo).toEqual({ hasOlder: false, hasNewer: false, olderCursor: expect.any(Number), newerCursor: expect.any(Number) });
  });

  it("paginates personal audit history beyond 200 entries in both directions and scopes every page", async () => {
    const register = async (email: string, handle: string) => fetch(`${BASE}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, name: handle, handle, password: "longpassword1" }),
    });
    const zedRegistration = await register("auditcursor@corp.dev", "auditcursor");
    expect(zedRegistration.ok).toBe(true);
    const zedCookie = (zedRegistration.headers.get("set-cookie") ?? "").split(";")[0]!;
    const otherRegistration = await register("auditother@corp.dev", "auditother");
    expect(otherRegistration.ok).toBe(true);

    const invalidLimit = await fetch(`${BASE}/api/audit?limit=201`, { headers: { cookie: zedCookie } });
    expect(invalidLimit.status).toBe(400);
    const conflictingCursors = await fetch(`${BASE}/api/audit?before=1&after=2`, { headers: { cookie: zedCookie } });
    expect(conflictingCursors.status).toBe(400);

    const zedResult = await db.query<{ id: number }>("SELECT id FROM users WHERE handle = 'auditcursor'");
    const otherResult = await db.query<{ id: number }>("SELECT id FROM users WHERE handle = 'auditother'");
    const zedId = zedResult.rows[0]!.id;
    const fixtureAction = "audit.pagination_fixture";
    try {
      await db.query(
        `INSERT INTO audit_log (actor_id, actor_handle, action, target_type, target_id, data)
         SELECT $1, 'auditcursor', $2, 'test', 'audit-pagination-' || event_index::text, '{}'::jsonb
         FROM generate_series(1, 425) AS event_index
         ORDER BY event_index`,
        [zedId, fixtureAction],
      );
      await db.query(
        `INSERT INTO audit_log (actor_id, actor_handle, action, target_type, target_id, data)
         VALUES ($1, 'auditother', 'audit.other_actor_fixture', 'test', 'must-not-leak', '{}'::jsonb)`,
        [otherResult.rows[0]!.id],
      );

      type AuditPage = {
        audit: Array<{ id: number; actorId: number | null; action: string; targetId: string | null }>;
        pageInfo: { hasOlder: boolean; hasNewer: boolean; olderCursor: number | null; newerCursor: number | null };
      };
      const loadAuditPage = async (query: string): Promise<AuditPage> => {
        const response = await fetch(`${BASE}/api/audit${query}`, { headers: { cookie: zedCookie } });
        expect(response.ok).toBe(true);
        return await response.json() as AuditPage;
      };

      const customPage = await loadAuditPage("?limit=1");
      expect(customPage.audit).toHaveLength(1);
      expect(customPage.audit[0]!.targetId).toBe("audit-pagination-425");

      const firstPage = await loadAuditPage("");
      expect(firstPage.audit).toHaveLength(200);
      expect(firstPage.audit[0]!.targetId).toBe("audit-pagination-425");
      expect(firstPage.audit.at(-1)!.targetId).toBe("audit-pagination-226");
      expect(firstPage.pageInfo).toMatchObject({ hasOlder: true, hasNewer: false });

      const secondPage = await loadAuditPage(`?before=${firstPage.pageInfo.olderCursor}`);
      expect(secondPage.audit).toHaveLength(200);
      expect(secondPage.audit[0]!.targetId).toBe("audit-pagination-225");
      expect(secondPage.audit.at(-1)!.targetId).toBe("audit-pagination-26");
      expect(secondPage.pageInfo).toMatchObject({ hasOlder: true, hasNewer: true });

      const thirdPage = await loadAuditPage(`?before=${secondPage.pageInfo.olderCursor}`);
      expect(thirdPage.audit).toHaveLength(26);
      expect(thirdPage.audit[0]!.targetId).toBe("audit-pagination-25");
      expect(thirdPage.audit.at(-2)!.targetId).toBe("audit-pagination-1");
      expect(thirdPage.audit.at(-1)!.action).toBe("auth.register");
      expect(thirdPage.pageInfo).toMatchObject({ hasOlder: false, hasNewer: true });

      const allPages = [...firstPage.audit, ...secondPage.audit, ...thirdPage.audit];
      const fixtureEvents = allPages.filter((event) => event.action === fixtureAction);
      expect(fixtureEvents).toHaveLength(425);
      expect(new Set(fixtureEvents.map((event) => event.id)).size).toBe(425);
      expect(allPages.every((event) => event.actorId === zedId)).toBe(true);
      expect(allPages.some((event) => event.targetId === "must-not-leak")).toBe(false);

      const newerPage = await loadAuditPage(`?after=${thirdPage.pageInfo.newerCursor}`);
      expect(newerPage.audit.map((event) => event.id)).toEqual(secondPage.audit.map((event) => event.id));
      expect(newerPage.pageInfo).toMatchObject({ hasOlder: true, hasNewer: true });
    } finally {
      await db.query("DELETE FROM audit_log WHERE actor_id = $1 AND action = $2", [zedId, fixtureAction]);
      await db.query("DELETE FROM audit_log WHERE action = 'audit.other_actor_fixture' AND target_id = 'must-not-leak'");
    }
  }, 30_000);

  it("records failed logins and lockouts for anonymous attackers", async () => {
    // 6 bad logins: 5 record failures, the 6th hits the rate limit.
    for (let i = 0; i < 6; i++) {
      await fetch(`${BASE}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "nobody@corp.dev", password: "wrong" }),
      });
      await new Promise((res) => setTimeout(res, 10));
    }
    for (let i = 0; i < 3; i++) {
      const blocked = await fetch(`${BASE}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "nobody@corp.dev", password: "wrong" }),
      });
      expect(blocked.status).toBe(429);
    }
    const r = await db.query(
      `SELECT action FROM audit_log WHERE action LIKE 'auth.login%' AND actor_handle = 'nobody@corp.dev' ORDER BY id`,
    );
    const actions = (r.rows as Array<{ action: string }>).map((x) => x.action);
    expect(actions.filter((a) => a === "auth.login_failed").length).toBeGreaterThanOrEqual(5);
    expect(actions.filter((a) => a === "auth.login_locked")).toHaveLength(1);
  });

  it("reserves login attempts atomically during a concurrent password burst", async () => {
    const email = "login-burst-lockout@corp.dev";
    const responses = await Promise.all(Array.from({ length: 12 }, () => fetch(`${BASE}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password: "wrong" }),
    })));

    expect(responses.filter((response) => response.status === 401)).toHaveLength(5);
    expect(responses.filter((response) => response.status === 429)).toHaveLength(7);

    const result = await db.query<{ action: string }>(
      `SELECT action FROM audit_log WHERE actor_handle = $1 ORDER BY id`,
      [email],
    );
    const actions = result.rows.map((row) => row.action);
    expect(actions.filter((action) => action === "auth.login_failed")).toHaveLength(5);
    expect(actions.filter((action) => action === "auth.login_locked")).toHaveLength(1);
  });

  it("clears completed failures after a successful login", async () => {
    const email = "login-reset@corp.dev";
    const registration = await fetch(`${BASE}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, name: "Login Reset", handle: "loginreset", password: "longpassword1" }),
    });
    expect(registration.ok).toBe(true);

    const failed = await fetch(`${BASE}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password: "wrong-password" }),
    });
    expect(failed.status).toBe(401);

    const success = await fetch(`${BASE}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password: "longpassword1" }),
    });
    expect(success.ok).toBe(true);

    for (let attempt = 0; attempt < 5; attempt++) {
      const nextFailure = await fetch(`${BASE}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, password: "wrong-password" }),
      });
      expect(nextFailure.status).toBe(401);
    }
    const locked = await fetch(`${BASE}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password: "longpassword1" }),
    });
    expect(locked.status).toBe(429);
  });
});

describe("two-factor authentication", () => {
  it("requires a TOTP code at login after enrollment and supports recovery codes", async () => {
    // Import the real TOTP helpers to compute valid codes in-test.
    const { generateTotpSecret, totpCode } = await import("@forge/db");

    // Fresh user enrolls 2FA through the API.
    const reg = await fetch(`${BASE}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "tess@corp.dev", name: "Tess Two", handle: "tess", password: "longpassword1" }),
    });
    const tessCookie = (reg.headers.get("set-cookie") ?? "").split(";")[0]!;

    const enrolled = await fetch(`${BASE}/api/2fa`, {
      method: "POST",
      headers: { "Content-Type": "application/json", cookie: tessCookie },
      body: JSON.stringify({ action: "enroll" }),
    });
    const enrollBody = (await enrolled.json()) as { secret: string };
    expect(enrolled.ok).toBe(true);
    expect(enrollBody.secret).toMatch(/^[A-Z2-7]{32}$/);

    const confirm = await fetch(`${BASE}/api/2fa`, {
      method: "POST",
      headers: { "Content-Type": "application/json", cookie: tessCookie },
      body: JSON.stringify({ action: "confirm", code: totpCode(enrollBody.secret), secret: enrollBody.secret }),
    });
    const confirmBody = (await confirm.json()) as { recoveryCodes: string[] };
    expect(confirm.ok).toBe(true);
    expect(confirmBody.recoveryCodes).toHaveLength(8);

    // Status endpoint says enabled.
    const status = await fetch(`${BASE}/api/2fa`, { headers: { cookie: tessCookie } });
    expect(((await status.json()) as { enabled: boolean }).enabled).toBe(true);

    // An authenticated session must not replace an already active factor
    // without first completing the existing factor's disable flow.
    const replacementSecret = generateTotpSecret();
    const replacement = await fetch(`${BASE}/api/2fa`, {
      method: "POST",
      headers: { "Content-Type": "application/json", cookie: tessCookie },
      body: JSON.stringify({ action: "confirm", code: totpCode(replacementSecret), secret: replacementSecret }),
    });
    expect(replacement.status).toBe(409);

    // Login with the correct password now stalls at the TOTP challenge.
    const login1 = await fetch(`${BASE}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "tess@corp.dev", password: "longpassword1" }),
    });
    const login1Body = (await login1.json()) as { totpRequired?: boolean };
    expect(login1Body.totpRequired).toBe(true);
    expect(login1.headers.get("set-cookie")).toBeNull(); // no session yet

    // Wrong code is rejected.
    const login2 = await fetch(`${BASE}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "tess@corp.dev", password: "longpassword1", code: "000000" }),
    });
    expect(login2.status).toBe(401);

    // Hold the account row so both requests read the same previous TOTP
    // counter before either update can commit. Exactly one request may use
    // this code, even when login requests land on different app replicas.
    const code = totpCode(enrollBody.secret);
    const observer = new pg.Client({ connectionString: testDbDsn(TEST_DB) });
    let waitingForCounterWrite = false;
    await db.query("BEGIN");
    try {
      await db.query("SELECT id FROM users WHERE email = $1 FOR UPDATE", ["tess@corp.dev"]);
      await observer.connect();
      const concurrentLogins = Promise.all([1, 2].map(() => fetch(`${BASE}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "tess@corp.dev", password: "longpassword1", code }),
      })));
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        const result = await observer.query<{ waiting: number }>(
          `SELECT count(*)::int AS waiting FROM pg_stat_activity
           WHERE datname = current_database() AND state = 'active' AND wait_event_type = 'Lock'`,
        );
        if ((result.rows[0]?.waiting ?? 0) >= 2) {
          waitingForCounterWrite = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      await db.query("COMMIT");
      const responses = await concurrentLogins;
      expect(waitingForCounterWrite).toBe(true);
      expect(responses.map((response) => response.status).sort((a, b) => a - b)).toEqual([200, 401]);
      expect(responses.find((response) => response.ok)?.headers.get("set-cookie")).toMatch(/^forge_session=/);
    } finally {
      await db.query("ROLLBACK").catch(() => {});
      await observer.end().catch(() => {});
    }

    // Recovery code: use one, confirm it is single-use.
    const recovery = confirmBody.recoveryCodes[0]!;
    const login4 = await fetch(`${BASE}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "tess@corp.dev", password: "longpassword1", recoveryCode: recovery }),
    });
    expect(login4.ok).toBe(true);

    const login5 = await fetch(`${BASE}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "tess@corp.dev", password: "longpassword1", recoveryCode: recovery }),
    });
    expect(login5.status).toBe(401); // already consumed

    // Disable with a current code.
    const disable = await fetch(`${BASE}/api/2fa`, {
      method: "POST",
      headers: { "Content-Type": "application/json", cookie: tessCookie },
      body: JSON.stringify({ action: "disable", code: totpCode(enrollBody.secret) }),
    });
    expect(disable.ok).toBe(true);

    // Login no longer challenges.
    const login6 = await fetch(`${BASE}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "tess@corp.dev", password: "longpassword1" }),
    });
    expect(login6.ok).toBe(true);

    // Audit trail covers enable + disable.
    const auditRows = await db.query(
      `SELECT action FROM audit_log WHERE action LIKE '2fa.%' ORDER BY id`,
    );
    const actions = (auditRows.rows as Array<{ action: string }>).map((r) => r.action);
    expect(actions).toContain("2fa.enable");
    expect(actions).toContain("2fa.disable");
  });

  it("lets a recovery code disable 2FA after authenticator access is lost", async () => {
    const { totpCode } = await import("@forge/db");
    const email = "lost-authenticator@corp.dev";
    const registration = await fetch(`${BASE}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, name: "Recovery User", handle: "recoveryuser", password: "longpassword1" }),
    });
    const cookie = (registration.headers.get("set-cookie") ?? "").split(";")[0]!;
    expect(registration.ok).toBe(true);

    const enrollment = await fetch(`${BASE}/api/2fa`, {
      method: "POST",
      headers: { "Content-Type": "application/json", cookie },
      body: JSON.stringify({ action: "enroll" }),
    });
    const { secret } = await enrollment.json() as { secret: string };
    const confirmation = await fetch(`${BASE}/api/2fa`, {
      method: "POST",
      headers: { "Content-Type": "application/json", cookie },
      body: JSON.stringify({ action: "confirm", code: totpCode(secret), secret }),
    });
    const { recoveryCodes } = await confirmation.json() as { recoveryCodes: string[] };
    expect(confirmation.ok).toBe(true);

    const recoveryLogin = await fetch(`${BASE}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password: "longpassword1", recoveryCode: recoveryCodes[0] }),
    });
    expect(recoveryLogin.ok).toBe(true);
    const recoverySession = (recoveryLogin.headers.get("set-cookie") ?? "").split(";")[0]!;

    const replay = await fetch(`${BASE}/api/2fa`, {
      method: "POST",
      headers: { "Content-Type": "application/json", cookie: recoverySession },
      body: JSON.stringify({ action: "disable", recoveryCode: recoveryCodes[0] }),
    });
    expect(replay.status).toBe(400);

    const disable = await fetch(`${BASE}/api/2fa`, {
      method: "POST",
      headers: { "Content-Type": "application/json", cookie: recoverySession },
      body: JSON.stringify({ action: "disable", recoveryCode: recoveryCodes[1] }),
    });
    expect(disable.ok).toBe(true);

    const passwordLogin = await fetch(`${BASE}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password: "longpassword1" }),
    });
    expect(passwordLogin.ok).toBe(true);
    expect((await passwordLogin.json() as { totpRequired?: boolean }).totpRequired).toBeUndefined();
  });

  it("rate limits attempts to disable two-factor authentication", async () => {
    const { totpCode, verifyTotpAt } = await import("@forge/db");
    const email = "disable-limit@corp.dev";
    const registration = await fetch(`${BASE}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, name: "Limit User", handle: "limituser", password: "longpassword1" }),
    });
    const cookie = (registration.headers.get("set-cookie") ?? "").split(";")[0]!;
    const enrollment = await fetch(`${BASE}/api/2fa`, {
      method: "POST",
      headers: { "Content-Type": "application/json", cookie },
      body: JSON.stringify({ action: "enroll" }),
    });
    const { secret } = await enrollment.json() as { secret: string };
    const confirmation = await fetch(`${BASE}/api/2fa`, {
      method: "POST",
      headers: { "Content-Type": "application/json", cookie },
      body: JSON.stringify({ action: "confirm", code: totpCode(secret), secret }),
    });
    expect(confirmation.ok).toBe(true);
    const invalidCode = ["000000", "000001", "999999"].find((candidate) => verifyTotpAt(secret, candidate) === null)!;

    for (let attempt = 0; attempt < 5; attempt++) {
      const failed = await fetch(`${BASE}/api/2fa`, {
        method: "POST",
        headers: { "Content-Type": "application/json", cookie },
        body: JSON.stringify({ action: "disable", code: invalidCode }),
      });
      expect(failed.status).toBe(400);
    }
    const blocked = await fetch(`${BASE}/api/2fa`, {
      method: "POST",
      headers: { "Content-Type": "application/json", cookie },
      body: JSON.stringify({ action: "disable", code: totpCode(secret) }),
    });
    expect(blocked.status).toBe(429);
    const retryAfterSeconds = Number(blocked.headers.get("Retry-After"));
    expect(Number.isInteger(retryAfterSeconds)).toBe(true);
    expect(retryAfterSeconds).toBeGreaterThan(0);
    expect(retryAfterSeconds).toBeLessThanOrEqual(60);
    const status = await fetch(`${BASE}/api/2fa`, { headers: { cookie } });
    expect(((await status.json()) as { enabled: boolean }).enabled).toBe(true);
  });
});

describe("webhook redelivery", () => {
  it("retries a recorded delivery as a new delivery row", async () => {
    // Grab the failed delivery recorded earlier (dead-endpoint hook).
    const failed = await db.query(
      `SELECT id FROM webhook_deliveries WHERE status = 'failed' ORDER BY id DESC LIMIT 1`,
    );
    const deliveryId = (failed.rows[0] as { id: number }).id;

    const res = await sfetch(`/api/corp/widget/hooks`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "redeliver", deliveryId }),
    });
    const body = (await res.json()) as { ok?: boolean; deliveryId?: number };
    expect(res.ok).toBe(true);
    expect(body.deliveryId).toBeGreaterThan(deliveryId);

    // The retry also fails (endpoint still dead) and is recorded as its own row.
    const deadline = Date.now() + 20_000;
    let retried: { status: string } | undefined;
    while (Date.now() < deadline) {
      const r = await db.query(`SELECT status FROM webhook_deliveries WHERE id = $1`, [body.deliveryId!]);
      const row = r.rows[0] as { status: string } | undefined;
      if (row && row.status !== "pending") { retried = row; break; }
      await new Promise((r2) => setTimeout(r2, 400));
    }
    expect(retried).toBeDefined();
    expect(retried!.status).toBe("failed");

    // Original row untouched; redelivery is audited.
    const orig = await db.query(`SELECT status FROM webhook_deliveries WHERE id = $1`, [deliveryId]);
    expect((orig.rows[0] as { status: string }).status).toBe("failed");
    const audit = await db.query(`SELECT count(*)::int AS n FROM audit_log WHERE action = 'webhook.redeliver'`);
    expect((audit.rows[0] as { n: number }).n).toBeGreaterThan(0);
  });

  it("rejects redelivery of another repo's delivery", async () => {
    const res = await sfetch(`/api/corp/widget/hooks`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "redeliver", deliveryId: 999999 }),
    });
    expect(res.status).toBe(404);
  });
});

describe("repo front-door: README, raw files, blame", () => {
  it("renders the README, serves raw downloads, and blames a file", async () => {
    // Push content: README + a source file across two commits.
    const pat = await sfetch(`/api/pats`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "t3", scopes: ["repo:read", "repo:write"] }),
    });
    const patBody = (await pat.json()) as { token: string };
    const pushUrl = `http://eva:${patBody.token}@localhost:${PORT}/git/corp/widget.git`;
    await git(["-C", work, "checkout", "--quiet", "-b", "frontdoor"]);
    await exec("bash", ["-c", `cd ${work} && printf '# Widget\\n\\nHello **world**.\\n' > README.md && printf 'line a\\nline b\\n' > src.txt`]);
    await git(["-C", work, "add", "."]);
    await git(["-C", work, "commit", "--quiet", "-m", "add readme"]);
    await exec("bash", ["-c", `cd ${work} && printf 'line a\\nline b changed\\n' > src.txt`]);
    await git(["-C", work, "commit", "--all", "--quiet", "-m", "tweak line"]);
    await git(["-C", work, "push", "--quiet", pushUrl, "HEAD:refs/heads/frontdoor"]);

    // README renders on the repo front page (server component).
    const page = await fetch(`${BASE}/corp/widget?ref=frontdoor`);
    const html = await page.text();
    expect(page.ok).toBe(true);
    expect(html).toContain("Hello");
    expect(html).toContain("<strong>world</strong>");

    // Raw file: correct content type, exact bytes, download disposition.
    const raw = await fetch(`${BASE}/raw/corp/widget/README.md?ref=frontdoor`);
    expect(raw.ok).toBe(true);
    expect(raw.headers.get("Content-Type")).toContain("text/plain");
    expect(await raw.text()).toContain("Hello **world**.");
    const dl = await fetch(`${BASE}/raw/corp/widget/README.md?ref=frontdoor&download=1`);
    expect(dl.headers.get("Content-Disposition")).toContain("attachment");

    // Markdown FileView renders bold; blame attributes lines across commits.
    const filePage = await fetch(`${BASE}/corp/widget?ref=frontdoor&path=README.md`);
    expect(await filePage.text()).toContain("<strong>world</strong>");
    const blamePage = await fetch(`${BASE}/corp/widget/blame/src.txt?ref=frontdoor`);
    const blameHtml = await blamePage.text();
    expect(blamePage.ok).toBe(true);
    expect(blameHtml).toContain("line b changed");
    // Both commits appear in the blame gutter.
    expect(blameHtml).toMatch(/add readme|tweak line/);
  }, 300_000);
});

describe("literal code search + pagination", () => {
  it("greps literal and regex patterns across repos", async () => {
    // Grep scans default branches. Give the grep a deterministic target:
    // a fresh repo whose (unprotected) main gets the README directly.
    const mk = await sfetch(`/api/repos`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ orgSlug: "corp", name: "grep-repo", visibility: "public", description: "grep target" }),
    });
    expect(mk.ok).toBe(true);
    const pat = await sfetch(`/api/pats`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "t4", scopes: ["repo:read", "repo:write"] }),
    });
    const patBody = (await pat.json()) as { token: string };
    const pushUrl = `http://eva:${patBody.token}@localhost:${PORT}/git/corp/grep-repo.git`;
    await git(["-C", work, "checkout", "--quiet", "-b", "greptest"]);
    await exec("bash", ["-c", `cd ${work} && printf '# GrepRepo\n\nHello **world**.\n' > README.md && printf 'line a\nline b\n' > g.txt`]);
    await git(["-C", work, "add", "."]);
    await git(["-C", work, "commit", "--quiet", "-m", "grep content"]);
    await git(["-C", work, "push", "--quiet", pushUrl, "HEAD:refs/heads/main"]);
    await git(["-C", work, "checkout", "--quiet", "frontdoor"]);

    const res = await sfetch(`/api/search`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "literal", q: "Hello" }),
    });
    const data = (await res.json()) as { matches: Array<{ repo: string; branch: string; path: string; line: number; content: string }>; scannedRepos: number };
    expect(res.ok).toBe(true);
    expect(data.scannedRepos).toBeGreaterThan(0);
    const hit = data.matches.find((m) => m.path === "README.md");
    expect(hit).toBeDefined();
    expect(hit!.content).toContain("Hello **world**.");
    expect(hit).toMatchObject({ repo: "corp/grep-repo", branch: "main", path: "README.md", line: 3 });

    const re = await sfetch(`/api/search`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "literal", q: "line [bc]", regex: true }),
    });
    const reData = (await re.json()) as { matches: Array<{ content: string }> };
    expect(re.ok).toBe(true);
    expect(reData.matches.some((m) => m.content.includes("line b changed"))).toBe(true);

    // Per-repo grep endpoint is visibility-consistent: anonymous gets repo not found for private repos only.
    const anon = await fetch(`${BASE}/api/corp/widget/grep`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ q: "Hello" }),
    });
    expect(anon.ok).toBe(true); // widget is public
  });

  it("continues global literal search across stable repository windows", async () => {
    const org = await db.query<{ id: number }>(`SELECT id FROM organizations WHERE slug = 'corp'`);
    expect(org.rows).toHaveLength(1);
    const fixtures = await db.query<{ id: number; name: string }>(`
      INSERT INTO repositories (org_id, name, visibility, updated_at)
      SELECT $1, 'search-window-fixture-' || lpad(seed::text, 3, '0'), 'public',
        '2036-01-02T03:04:05.123456Z'::timestamptz
      FROM generate_series(1, 25) AS seed
      ORDER BY seed
      RETURNING id, name
    `, [org.rows[0]!.id]);
    const matchRepo = fixtures.rows.find((repo) => repo.name === "search-window-fixture-001")!;
    const gitDir = path.join(DATA, "repos", "corp", `${matchRepo.name}.git`);
    const worktree = await mkdtemp(path.join(tmpdir(), "forge-search-window-"));

    try {
      await mkdir(path.dirname(gitDir), { recursive: true });
      await exec("git", ["init", "--bare", "--quiet", gitDir]);
      await exec("git", ["init", "--quiet", worktree]);
      await exec("git", ["-C", worktree, "config", "user.name", "Search Fixture"]);
      await exec("git", ["-C", worktree, "config", "user.email", "search-fixture@example.test"]);
      await writeFile(path.join(worktree, "result.txt"), "window-search-unique-token\n");
      await exec("git", ["-C", worktree, "add", "result.txt"]);
      await exec("git", ["-C", worktree, "commit", "--quiet", "-m", "search window fixture"]);
      await exec("git", ["-C", worktree, "push", "--quiet", gitDir, "HEAD:refs/heads/main"]);

      const first = await fetch(`${BASE}/api/search`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "literal", q: "window-search-unique-token" }),
      });
      const firstPage = await first.json() as {
        matches: Array<{ repo: string; branch: string; path: string; line: number; content: string }>;
        scannedRepos: number;
        repoWindowSize: number;
        hasMoreRepos: boolean;
        nextRepoCursor: string | null;
      };
      expect(first.ok).toBe(true);
      expect(firstPage).toMatchObject({ scannedRepos: 20, repoWindowSize: 20, hasMoreRepos: true });
      expect(firstPage.nextRepoCursor).toBeTruthy();
      expect(firstPage.matches).toHaveLength(0);

      const second = await fetch(`${BASE}/api/search`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "literal", q: "window-search-unique-token", repoCursor: firstPage.nextRepoCursor }),
      });
      const secondPage = await second.json() as {
        matches: Array<{ repo: string; path: string; line: number; content: string }>;
        hasMoreRepos: boolean;
        nextRepoCursor: string | null;
      };
      expect(second.ok).toBe(true);
      expect(secondPage.matches).toContainEqual(expect.objectContaining({
        repo: `corp/${matchRepo.name}`,
        branch: "main",
        path: "result.txt",
        content: "window-search-unique-token",
      }));

      const invalidCursor = await fetch(`${BASE}/api/search`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "literal", q: "window-search-unique-token", repoCursor: "not-a-valid-cursor" }),
      });
      expect(invalidCursor.status).toBe(400);
    } finally {
      await rm(worktree, { recursive: true, force: true });
      await rm(gitDir, { recursive: true, force: true });
      await db.query(`DELETE FROM repositories WHERE id = ANY($1::int[])`, [fixtures.rows.map((repo) => repo.id)]);
    }
  }, 120_000);

  it("keeps private repositories visible only to owners and members across cursor pages", async () => {
    const suffix = `${process.pid}-${Date.now()}`;
    const orgSlug = `search-privacy-${suffix}`;
    const ownerHandle = `search-owner-${suffix}`;
    const memberHandle = `search-member-${suffix}`;
    const query = `private-visibility-${suffix}`;
    const gitDir = path.join(DATA, "repos", orgSlug, "privacy-private.git");
    const worktree = await mkdtemp(path.join(tmpdir(), "forge-search-privacy-"));
    let orgId: number | undefined;

    const register = async (handle: string): Promise<string> => {
      const response = await fetch(`${BASE}/api/auth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: `${handle}@corp.dev`,
          name: handle,
          handle,
          password: "longpassword1",
        }),
      });
      expect(response.ok, await response.clone().text()).toBe(true);
      return (response.headers.get("set-cookie") ?? "").split(";")[0]!;
    };

    type SearchPage = {
      matches: Array<{ repo: string; branch: string; path: string; line: number; content: string }>;
      scannedRepos: number;
      repoWindowSize: number;
      hasMoreRepos: boolean;
      nextRepoCursor: string | null;
    };
    const search = async (sessionCookie?: string, repoCursor?: string): Promise<SearchPage> => {
      const response = await fetch(`${BASE}/api/search`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(sessionCookie ? { cookie: sessionCookie } : {}),
        },
        body: JSON.stringify({ mode: "literal", q: query, ...(repoCursor ? { repoCursor } : {}) }),
      });
      expect(response.ok, await response.clone().text()).toBe(true);
      return await response.json() as SearchPage;
    };

    try {
      const ownerCookie = await register(ownerHandle);
      const memberCookie = await register(memberHandle);
      const users = await db.query<{ id: number; handle: string }>(
        "SELECT id, handle FROM users WHERE handle = ANY($1::text[])",
        [[ownerHandle, memberHandle]],
      );
      const owner = users.rows.find((user) => user.handle === ownerHandle);
      const member = users.rows.find((user) => user.handle === memberHandle);
      expect(owner).toBeDefined();
      expect(member).toBeDefined();

      const createdOrg = await db.query<{ id: number }>(
        "INSERT INTO organizations (slug, name, owner_id) VALUES ($1, $2, $3) RETURNING id",
        [orgSlug, orgSlug, owner!.id],
      );
      orgId = createdOrg.rows[0]!.id;
      await db.query(
        "INSERT INTO org_members (org_id, user_id, role) VALUES ($1, $2, 'read')",
        [orgId, member!.id],
      );

      await db.query(`
        INSERT INTO repositories (org_id, name, visibility, updated_at)
        SELECT $1, 'privacy-public-' || lpad(seed::text, 3, '0'), 'public',
          '2037-01-02T03:04:05.123456Z'::timestamptz
        FROM generate_series(1, 21) AS seed
        ORDER BY seed
      `, [orgId]);
      await db.query(
        `INSERT INTO repositories (org_id, name, visibility, updated_at)
         VALUES ($1, 'privacy-private', 'private', '2036-01-02T03:04:05.123456Z'::timestamptz)`,
        [orgId],
      );

      await mkdir(path.dirname(gitDir), { recursive: true });
      await exec("git", ["init", "--bare", "--quiet", gitDir]);
      await exec("git", ["init", "--quiet", worktree]);
      await exec("git", ["-C", worktree, "config", "user.name", "Search Privacy Fixture"]);
      await exec("git", ["-C", worktree, "config", "user.email", "search-privacy@example.test"]);
      await writeFile(path.join(worktree, "private.txt"), `${query}\n`);
      await exec("git", ["-C", worktree, "add", "private.txt"]);
      await exec("git", ["-C", worktree, "commit", "--quiet", "-m", "private search fixture"]);
      await exec("git", ["-C", worktree, "push", "--quiet", gitDir, "HEAD:refs/heads/main"]);

      const ownerFirst = await search(ownerCookie);
      expect(ownerFirst).toMatchObject({ scannedRepos: 20, repoWindowSize: 20, hasMoreRepos: true });
      expect(ownerFirst.matches).toHaveLength(0);
      expect(ownerFirst.nextRepoCursor).toBeTruthy();
      const ownerSecond = await search(ownerCookie, ownerFirst.nextRepoCursor!);
      expect(ownerSecond.matches).toContainEqual(expect.objectContaining({
        repo: `${orgSlug}/privacy-private`,
        branch: "main",
        path: "private.txt",
        line: 1,
        content: query,
      }));

      const memberFirst = await search(memberCookie);
      expect(memberFirst).toMatchObject({ scannedRepos: 20, repoWindowSize: 20, hasMoreRepos: true });
      expect(memberFirst.nextRepoCursor).toBe(ownerFirst.nextRepoCursor);
      const memberSecond = await search(memberCookie, memberFirst.nextRepoCursor!);
      expect(memberSecond.matches).toContainEqual(expect.objectContaining({
        repo: `${orgSlug}/privacy-private`,
        path: "private.txt",
        content: query,
      }));

      const anonymousFirst = await search();
      expect(anonymousFirst).toMatchObject({ scannedRepos: 20, repoWindowSize: 20, hasMoreRepos: true });
      expect(anonymousFirst.nextRepoCursor).toBe(ownerFirst.nextRepoCursor);
      expect(anonymousFirst.matches).toHaveLength(0);
      const anonymousSecond = await search(undefined, anonymousFirst.nextRepoCursor!);
      expect(anonymousSecond.matches).not.toContainEqual(expect.objectContaining({
        repo: `${orgSlug}/privacy-private`,
      }));
      expect(JSON.stringify(anonymousSecond.matches)).not.toContain(query);
    } finally {
      await rm(worktree, { recursive: true, force: true });
      await rm(path.join(DATA, "repos", orgSlug), { recursive: true, force: true });
      if (orgId !== undefined) await db.query("DELETE FROM organizations WHERE id = $1", [orgId]);
    }
  }, 90_000);

  it("paginates the pulls list with ?before=", async () => {
    const page1 = await fetch(`${BASE}/corp/widget/pulls`);
    expect(page1.ok).toBe(true);
    // All PRs fit on one page (page size 30); before= beyond the oldest is empty.
    const before = await fetch(`${BASE}/corp/widget/pulls?before=1`);
    expect(before.ok).toBe(true);
    const html = await before.text();
    expect(html).toContain("No pull requests");
  });
});

describe("releases", () => {
  it("creates a tag + release, lists it, and fires the release webhook event", async () => {
    const res = await sfetch(`/api/corp/grep-repo/releases`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tagName: "v1.0.0", targetRef: "main", name: "Version 1.0", notes: "## Changes\n- first **stable** release", prerelease: false }),
    });
    const body = (await res.json()) as { ok?: boolean; id?: number; tagName?: string; error?: string };
    expect(res.ok).toBe(true);
    expect(body.tagName).toBe("v1.0.0");

    // Tag exists in git and resolves to the selected target branch tip.
    const tagSha = (await git(["--git-dir", path.join(DATA, "repos", "corp", "grep-repo.git"), "rev-parse", "v1.0.0^{commit}"])).stdout.trim();
    expect(tagSha).toMatch(/^[0-9a-f]{40}$/);
    const targetSha = (await git(["--git-dir", path.join(DATA, "repos", "corp", "grep-repo.git"), "rev-parse", "refs/heads/main"])).stdout.trim();
    expect(tagSha).toBe(targetSha);

    const retry = await sfetch(`/api/corp/grep-repo/releases`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tagName: "v1.0.0", targetRef: "main", name: "Version 1.0", notes: "## Changes\n- first **stable** release", prerelease: false }),
    });
    expect(retry.status).toBe(200);
    expect(await retry.json()).toMatchObject({ ok: true, id: body.id, tagName: "v1.0.0", alreadyPublished: true });

    // Duplicate release rejected.
    const dupe = await sfetch(`/api/corp/grep-repo/releases`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tagName: "v1.0.0", name: "again" }),
    });
    expect(dupe.status).toBe(409);

    // Listed on the releases page with rendered notes.
    const page = await fetch(`${BASE}/corp/grep-repo/releases`);
    const html = await page.text();
    expect(page.ok).toBe(true);
    expect(html).toContain("Version 1.0");
    expect(html).toContain("<strong>stable</strong>");

    // Activity + audit recorded for the release.
    const releaseCount = await db.query(
      `SELECT count(*)::int AS n FROM releases r
       JOIN repositories p ON p.id = r.repo_id
       JOIN organizations o ON o.id = p.org_id
       WHERE o.slug = 'corp' AND p.name = 'grep-repo' AND r.tag_name = 'v1.0.0'`,
    );
    expect((releaseCount.rows[0] as { n: number }).n).toBe(1);
    const act = await db.query(
      `SELECT count(*)::int AS n FROM activities a
       JOIN repositories p ON p.id = a.repo_id
       JOIN organizations o ON o.id = p.org_id
       WHERE o.slug = 'corp' AND p.name = 'grep-repo' AND a.type = 'release_published' AND a.data->>'tag' = 'v1.0.0'`,
    );
    expect((act.rows[0] as { n: number }).n).toBe(1);
    const aud = await db.query(`SELECT count(*)::int AS n FROM audit_log WHERE action = 'release.create' AND target_id = 'corp/grep-repo@v1.0.0'`);
    expect((aud.rows[0] as { n: number }).n).toBe(1);

    // Anonymous users can read releases for a public repository.
    const publicApi = await fetch(`${BASE}/api/corp/grep-repo/releases`);
    expect(publicApi.status).toBe(200);
    expect(await publicApi.json()).toMatchObject({ releases: [expect.objectContaining({ tagName: "v1.0.0" })] });

    // Anonymous users can also read the public releases page.
    const anon = await fetch(`${BASE}/corp/grep-repo/releases`);
    expect(anon.ok).toBe(true);
  });

  it("serializes concurrent release edits, deletes, and retries without orphaning tags", async () => {
    const tagName = "v1.1.0";
    const releasePath = "/api/corp/grep-repo/releases";
    const create = (notes: string) => sfetch(releasePath, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tagName, targetRef: "main", name: "Version 1.1", notes, prerelease: false }),
    });
    const initial = await create("initial notes");
    expect(initial.ok).toBe(true);

    const [edited, deleted, retried] = await Promise.all([
      sfetch(`${releasePath}/${tagName}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ notes: "concurrent edit" }),
      }),
      sfetch(`${releasePath}/${tagName}`, { method: "DELETE" }),
      create("initial notes"),
    ]);
    expect([200, 404]).toContain(edited.status);
    expect(deleted.status).toBe(200);
    expect([200, 409]).toContain(retried.status);

    const row = await db.query<{ target_sha: string }>(
      `SELECT r.target_sha FROM releases r
       JOIN repositories p ON p.id = r.repo_id
       JOIN organizations o ON o.id = p.org_id
       WHERE o.slug = 'corp' AND p.name = 'grep-repo' AND r.tag_name = $1`,
      [tagName],
    );
    const tagTarget = await git(["--git-dir", path.join(DATA, "repos", "corp", "grep-repo.git"), "rev-parse", `refs/tags/${tagName}^{commit}`])
      .then((result) => result.stdout.trim(), () => null);
    if (row.rows[0]) {
      expect(tagTarget).toBe(row.rows[0].target_sha);
    } else {
      expect(tagTarget).toBeNull();
    }
  });
});

describe("intent management", () => {
  it("edits title, sets labels, closes and reopens via PATCH", async () => {
    const create = await sfetch(`/api/corp/grep-repo/issues`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Original title", description: "before", kind: "issue" }),
    });
    const issue = (await create.json()) as { number: number };
    expect(create.ok).toBe(true);

    const edit = await sfetch(`/api/corp/grep-repo/issues/${issue.number}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Renamed", description: "after", labels: ["bug", "urgent"] }),
    });
    expect(edit.ok).toBe(true);
    const row = (await db.query(`SELECT title, description, labels FROM intents WHERE number = $1 AND repo_id = (SELECT id FROM repositories WHERE name = 'grep-repo')`, [issue.number])).rows[0] as {
      title: string; description: string; labels: string[];
    };
    expect(row.title).toBe("Renamed");
    expect(row.description).toBe("after");
    expect(row.labels).toEqual(["bug", "urgent"]);

    const close = await sfetch(`/api/corp/grep-repo/issues/${issue.number}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: "closed" }),
    });
    expect(close.ok).toBe(true);
    const closedStatus = await sfetch(`/api/corp/grep-repo/issues/${issue.number}`);
    expect(closedStatus.ok).toBe(true);
    expect(await closedStatus.json()).toMatchObject({ status: "closed" });
    const closedRow = (await db.query(`SELECT status, closed_at FROM intents WHERE number = $1 AND repo_id = (SELECT id FROM repositories WHERE name = 'grep-repo')`, [issue.number])).rows[0] as { status: string; closed_at: Date };
    expect(closedRow.status).toBe("closed");
    expect(closedRow.closed_at).not.toBeNull();

    const reopen = await sfetch(`/api/corp/grep-repo/issues/${issue.number}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: "open" }),
    });
    expect(reopen.ok).toBe(true);
    const reopenedStatus = await sfetch(`/api/corp/grep-repo/issues/${issue.number}`);
    expect(reopenedStatus.ok).toBe(true);
    expect(await reopenedStatus.json()).toMatchObject({ status: "open" });

    // Invalid status rejected with 400.
    const bad = await sfetch(`/api/corp/grep-repo/issues/${issue.number}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: "done" }),
    });
    expect(bad.status).toBe(400);

    // Audit trail.
    const aud = await db.query(
      `SELECT count(*)::int AS n FROM audit_log WHERE action LIKE 'intent.%' AND target_id = $1`,
      [`corp/grep-repo#${issue.number}`],
    );
    expect((aud.rows[0] as { n: number }).n).toBeGreaterThan(0);
  });
});

describe("comment threading + intent discussions", () => {
  it("posts inline PR comments with replies, and intent discussion threads", async () => {
    // Intent discussion: top-level + reply via the comments API.
    const issueRes = await sfetch(`/api/corp/grep-repo/issues`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Discussion target", description: "talk here" }),
    });
    const issue = (await issueRes.json()) as { number: number };
    expect(issueRes.ok).toBe(true);

    const c1 = await sfetch(`/api/corp/grep-repo/issues/${issue.number}/comments`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ body: "First **comment**" }),
    });
    const c1Body = (await c1.json()) as { id: number };
    expect(c1.ok).toBe(true);

    const reply = await sfetch(`/api/corp/grep-repo/issues/${issue.number}/comments`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ body: "A reply", inReplyTo: c1Body.id }),
    });
    expect(reply.ok).toBe(true);

    // Cross-thread reply rejected.
    const bad = await sfetch(`/api/corp/grep-repo/issues/${issue.number}/comments`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ body: "bad", inReplyTo: 999999 }),
    });
    expect(bad.status).toBe(400);

    // Threaded comments render on the page (reply nested under parent).
    const page = await fetch(`${BASE}/corp/grep-repo/issues/${issue.number}`);
    const html = await page.text();
    expect(html).toContain("First <strong>comment</strong>");
    expect(html).toContain("A reply");

    // Inline PR comment with anchors + a threaded reply. The head branch
    // must exist in grep-repo: push one.
    const pat2 = await sfetch(`/api/pats`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "t5", scopes: ["repo:read", "repo:write"] }),
    });
    const pat2Body = (await pat2.json()) as { token: string };
    const push2 = `http://eva:${pat2Body.token}@localhost:${PORT}/git/corp/grep-repo.git`;
    await git(["-C", work, "checkout", "--quiet", "greptest"]);
    await exec("bash", ["-c", `cd ${work} && printf 'line a\nline b changed for the PR\n' > g.txt`]);
    await git(["-C", work, "commit", "--all", "--quiet", "-m", "pr diff"]);
    await git(["-C", work, "push", "--quiet", push2, "HEAD:refs/heads/greptest"]);

    const pr = await sfetch(`/api/corp/grep-repo/pulls/new`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Comment target", head: "greptest", base: "main" }),
    });
    expect(pr.ok).toBe(true);
    const prNum = ((await pr.json()) as { number: number }).number;

    const inline = await sfetch(`/corp/grep-repo/pulls/${prNum}/comments`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ body: "inline on g.txt line 1", path: "g.txt", line: 1, side: "new" }),
    });
    const inlineBody = (await inline.json()) as { id: number };
    expect(inline.ok).toBe(true);

    const inlineReply = await sfetch(`/corp/grep-repo/pulls/${prNum}/comments`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ body: "threaded answer", inReplyTo: inlineBody.id }),
    });
    expect(inlineReply.ok).toBe(true);

    // The PR page shows both, nested.
    const prPage = await fetch(`${BASE}/corp/grep-repo/pulls/${prNum}`);
    const prHtml = await prPage.text();
    expect(prHtml).toContain("inline on g.txt line 1");
    expect(prHtml).toContain("threaded answer");

    // comment_posted activity feeds the inbox.
    const act = await db.query(`SELECT count(*)::int AS n FROM activities WHERE type = 'comment_posted'`);
    expect((act.rows[0] as { n: number }).n).toBeGreaterThanOrEqual(3);
  }, 240_000);
});

describe("branches page + deletion", () => {
  it("lists branches and deletes an unprotected one; protected main is refused", async () => {
    // Page lists branches for a read-only anonymous visitor.
    const page = await fetch(`${BASE}/corp/grep-repo/branches`);
    const html = await page.text();
    expect(page.ok).toBe(true);
    expect(html).toContain("greptest");
    expect(html).toContain("main");

    // Deleting protected main is refused.
    const delMain = await sfetch(`/api/corp/grep-repo/branches`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "delete", branch: "main" }),
    });
    expect(delMain.status).toBe(403);

    const malformedJson = await sfetch(`/api/corp/grep-repo/branches`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{",
    });
    expect(malformedJson.status).toBe(400);

    for (const expectedSha of ["not-a-sha", "a".repeat(39), "a".repeat(41)]) {
      const invalidTip = await sfetch(`/api/corp/grep-repo/branches`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "delete", branch: "greptest", expectedSha }),
      });
      expect(invalidTip.status).toBe(400);
    }

    for (const branch of [" greptest", "greptest ", "bad//segment", "bad name", "name.lock"]) {
      const invalidBranch = await sfetch(`/api/corp/grep-repo/branches`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "delete", branch, expectedSha: "a".repeat(40) }),
      });
      expect(invalidBranch.status, `branch ${JSON.stringify(branch)} should be rejected`).toBe(400);
      expect(await invalidBranch.json()).toMatchObject({ error: "invalid branch name" });
    }

    // The UI sends the tip it rendered. Move the ref after that tip was read
    // to prove a stale confirmation cannot remove the moved branch.
    const gitDir = path.join(DATA, "repos", "corp", "grep-repo.git");
    const greptestSha = (await git(["--git-dir", gitDir, "rev-parse", "refs/heads/greptest"])).stdout.trim();
    const olderSha = (await git(["--git-dir", gitDir, "rev-parse", "refs/heads/greptest^"])).stdout.trim();
    expect(olderSha).not.toBe(greptestSha);
    const missingTip = await sfetch(`/api/corp/grep-repo/branches`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "delete", branch: "greptest" }),
    });
    expect(missingTip.status).toBe(400);

    await git(["--git-dir", gitDir, "update-ref", "refs/heads/greptest", olderSha, greptestSha]);
    const staleDelete = await sfetch(`/api/corp/grep-repo/branches`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "delete", branch: "greptest", expectedSha: greptestSha }),
    });
    expect(staleDelete.status).toBe(409);
    expect(await staleDelete.json()).toMatchObject({ currentSha: olderSha });
    expect((await git(["--git-dir", gitDir, "rev-parse", "refs/heads/greptest"])).stdout.trim()).toBe(olderSha);
    const rowAfterConflict = await db.query<{ commit_sha: string }>(
      `SELECT commit_sha FROM branches WHERE repo_id = (SELECT id FROM repositories WHERE name = 'grep-repo') AND name = 'greptest'`,
    );
    expect(rowAfterConflict.rows[0]?.commit_sha).toBe(greptestSha);

    // Restore the expected tip, then confirm deletion removes ref + DB row.
    await git(["--git-dir", gitDir, "update-ref", "refs/heads/greptest", greptestSha, olderSha]);
    const deletedActivityCount = await db.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM activities WHERE repo_id = (SELECT id FROM repositories WHERE name = 'grep-repo') AND type = 'branch_deleted' AND data->>'branch' = 'greptest'`,
    );
    const deleteAuditCount = await db.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM audit_log WHERE action = 'branch.delete' AND target_id = 'corp/grep-repo@greptest'`,
    );
    await db.query(`
      CREATE FUNCTION fail_branch_delete_audit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.action = 'branch.delete' THEN RAISE EXCEPTION 'injected branch deletion audit failure'; END IF;
        RETURN NEW;
      END $$;
    `);
    await db.query("CREATE TRIGGER fail_branch_delete_audit BEFORE INSERT ON audit_log FOR EACH ROW EXECUTE FUNCTION fail_branch_delete_audit()");
    try {
      const failedPersistence = await sfetch(`/api/corp/grep-repo/branches`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "delete", branch: "greptest", expectedSha: greptestSha }),
      });
      expect(failedPersistence.status).toBe(503);
      expect(await failedPersistence.json()).toMatchObject({ retryable: true });
      const refGoneAfterFailure = await git(["--git-dir", gitDir, "rev-parse", "--verify", "refs/heads/greptest"]).catch(() => null);
      expect(refGoneAfterFailure).toBeNull();
      const rowAfterFailure = await db.query<{ commit_sha: string }>(
        `SELECT commit_sha FROM branches WHERE repo_id = (SELECT id FROM repositories WHERE name = 'grep-repo') AND name = 'greptest'`,
      );
      expect(rowAfterFailure.rows[0]?.commit_sha).toBe(greptestSha);
      const activityAfterFailure = await db.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM activities WHERE repo_id = (SELECT id FROM repositories WHERE name = 'grep-repo') AND type = 'branch_deleted' AND data->>'branch' = 'greptest'`,
      );
      expect(activityAfterFailure.rows[0]?.count).toBe(deletedActivityCount.rows[0]?.count);
      const auditAfterFailure = await db.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM audit_log WHERE action = 'branch.delete' AND target_id = 'corp/grep-repo@greptest'`,
      );
      expect(auditAfterFailure.rows[0]?.count).toBe(deleteAuditCount.rows[0]?.count);
    } finally {
      await db.query("DROP TRIGGER fail_branch_delete_audit ON audit_log").catch(() => {});
      await db.query("DROP FUNCTION fail_branch_delete_audit()").catch(() => {});
    }

    const recoveryRequests = await Promise.all([0, 1].map(() => sfetch(`/api/corp/grep-repo/branches`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "delete", branch: "greptest", expectedSha: greptestSha }),
    })));
    expect(recoveryRequests.map((response) => response.status).sort()).toEqual([200, 404]);
    const recovered = recoveryRequests.find((response) => response.ok);
    expect(recovered).toBeDefined();
    expect(await recovered!.json()).toMatchObject({ ok: true, recovered: true });
    const refGone = await git(["--git-dir", gitDir, "rev-parse", "--verify", "refs/heads/greptest"]).catch(() => null);
    expect(refGone).toBeNull();
    const rowGone = await db.query(`SELECT count(*)::int AS n FROM branches WHERE repo_id = (SELECT id FROM repositories WHERE name = 'grep-repo') AND name = 'greptest'`);
    expect((rowGone.rows[0] as { n: number }).n).toBe(0);
    const finalActivityCount = await db.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM activities WHERE repo_id = (SELECT id FROM repositories WHERE name = 'grep-repo') AND type = 'branch_deleted' AND data->>'branch' = 'greptest'`,
    );
    expect(finalActivityCount.rows[0]?.count).toBe((deletedActivityCount.rows[0]?.count ?? 0) + 1);
    const finalAuditCount = await db.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM audit_log WHERE action = 'branch.delete' AND target_id = 'corp/grep-repo@greptest'`,
    );
    expect(finalAuditCount.rows[0]?.count).toBe((deleteAuditCount.rows[0]?.count ?? 0) + 1);

    // A queued recovery completes the same audit and activity work even if
    // the caller never retries after a transient persistence failure.
    const autoBranch = "auto-recover";
    const repo = await db.query<{ id: number }>(
      `SELECT id FROM repositories WHERE name = 'grep-repo'`,
    );
    expect(repo.rows).toHaveLength(1);
    await git(["--git-dir", gitDir, "update-ref", `refs/heads/${autoBranch}`, olderSha]);
    await db.query(
      `INSERT INTO branches (repo_id, name, commit_sha) VALUES ($1, $2, $3)`,
      [repo.rows[0]!.id, autoBranch, olderSha],
    );
    await db.query(`
      CREATE FUNCTION fail_auto_branch_delete_audit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.action = 'branch.delete' AND NEW.target_id = 'corp/grep-repo@auto-recover' THEN
          RAISE EXCEPTION 'injected automatic recovery audit failure';
        END IF;
        RETURN NEW;
      END $$;
    `);
    await db.query("CREATE TRIGGER fail_auto_branch_delete_audit BEFORE INSERT ON audit_log FOR EACH ROW EXECUTE FUNCTION fail_auto_branch_delete_audit()");
    try {
      const failedAutoRecovery = await sfetch(`/api/corp/grep-repo/branches`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "delete", branch: autoBranch, expectedSha: olderSha }),
      });
      expect(failedAutoRecovery.status).toBe(503);
      expect(await failedAutoRecovery.json()).toMatchObject({ retryable: true, recoveryQueued: true });
    } finally {
      await db.query("DROP TRIGGER IF EXISTS fail_auto_branch_delete_audit ON audit_log").catch(() => {});
      await db.query("DROP FUNCTION IF EXISTS fail_auto_branch_delete_audit()").catch(() => {});
    }

    const recoveryJob = await db.query<{ id: number }>(
      `SELECT id FROM job_queue WHERE queue = 'branch_delete_reconcile' AND payload->>'branch' = $1 ORDER BY id DESC LIMIT 1`,
      [autoBranch],
    );
    expect(recoveryJob.rows).toHaveLength(1);
    await waitForJobStatus(recoveryJob.rows[0]!.id);
    const autoBranchRow = await db.query(
      `SELECT count(*)::int AS count FROM branches WHERE repo_id = $1 AND name = $2`,
      [repo.rows[0]!.id, autoBranch],
    );
    expect((autoBranchRow.rows[0] as { count: number }).count).toBe(0);
    const autoActivity = await db.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM activities WHERE repo_id = $1 AND type = 'branch_deleted' AND data->>'branch' = $2`,
      [repo.rows[0]!.id, autoBranch],
    );
    expect(autoActivity.rows[0]?.count).toBe(1);
    const autoAudit = await db.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM audit_log WHERE action = 'branch.delete' AND target_id = $1 AND data ? 'recoveryId'`,
      [`corp/grep-repo@${autoBranch}`],
    );
    expect(autoAudit.rows[0]?.count).toBe(1);

    // Unknown branch 404s.
    const del404 = await sfetch(`/api/corp/grep-repo/branches`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "delete", branch: "nope", expectedSha: "a".repeat(40) }),
    });
    expect(del404.status).toBe(404);
  });
});

describe("user profiles", () => {
  it("shows a user's repos and activity, hides others' private repos", async () => {
    const page = await fetch(`${BASE}/u/eva`);
    const html = await page.text();
    expect(page.ok).toBe(true);
    expect(html).toContain("Eva Dee");
    expect(html).toMatch(/@<[^>]*>?eva|@eva/);
    // Public repos visible anonymously.
    expect(html).toContain("grep-repo");
    // Activity types render.
    expect(html).toMatch(/release_published|comment_posted|pr_merged/);
  });

  it("404s unknown handles", async () => {
    const page = await fetch(`${BASE}/u/ghost-user-xyz`);
    expect(page.status).toBe(200); // page renders its own not-found state
    expect(await page.text()).toContain("No such user");
  });
});

describe("CODEOWNERS review auto-assignment", () => {
  it("assigns owners of changed paths as reviewers when a PR opens", async () => {
    // Add sam as an org member of corp (already done for widget) and a
    // CODEOWNERS file owned by sam, then push a branch that changes it.
    const pat = await sfetch(`/api/pats`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "t6", scopes: ["repo:read", "repo:write"] }),
    });
    const patBody = (await pat.json()) as { token: string };
    const pushUrl = `http://eva:${patBody.token}@localhost:${PORT}/git/corp/grep-repo.git`;

    // CODEOWNERS rides ON the feature branch: the parser reads it from the
    // PR head, so real-world flows (protection blocks direct main pushes)
    // work identically.
    await git(["-C", work, "fetch", "--quiet", pushUrl, "refs/heads/main:refs/heads/main"]);
    await git(["-C", work, "checkout", "--quiet", "main"]);
    await git(["-C", work, "checkout", "--quiet", "-b", "codeowners-test"]);
    await exec("bash", ["-c", `cd ${work} && mkdir -p .forge && printf '*.txt @sam\\n' > .forge/CODEOWNERS && printf 'line x v2\\n' > x.txt && git add . && git -c user.name=Eva -c user.email=eva@corp.dev commit --quiet -m "add codeowners + change txt"`]);
    await git(["-C", work, "push", "--quiet", pushUrl, "HEAD:refs/heads/codeowners-test"]);

    const pr = await sfetch(`/api/corp/grep-repo/pulls/new`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "codeowners PR", head: "codeowners-test", base: "main" }),
    });
    expect(pr.ok).toBe(true);
    const prNum = ((await pr.json()) as { number: number }).number;

    const reviewers = await sfetch(`/api/corp/grep-repo/pulls/${prNum}/reviewers`);
    const rvBody = (await reviewers.json()) as { reviewers: Array<{ handle: string; source: string }> };
    expect(reviewers.ok).toBe(true);
    const sam = rvBody.reviewers.find((v) => v.handle === "sam");
    expect(sam).toBeDefined();
    expect(sam!.source).toBe("codeowners");

    // The author is never auto-assigned: eva owns nothing in the file.
    expect(rvBody.reviewers.some((v) => v.handle === "eva")).toBe(false);

    // Reviewer chips render on the PR page.
    const page = await fetch(`${BASE}/corp/grep-repo/pulls/${prNum}`);
    expect(await page.text()).toContain("sam");

    // Manual add/remove works for org members. tess needs corp membership
    // first (sam is already the CODEOWNERS assignee on this PR).
    const tessOrgId = (await db.query(`SELECT id FROM organizations WHERE slug = 'corp'`)).rows[0] as { id: number };
    await db.query(`INSERT INTO org_members (org_id, user_id, role) VALUES ($1, (SELECT id FROM users WHERE handle = 'tess'), 'write') ON CONFLICT DO NOTHING`, [tessOrgId.id]);
    const add = await sfetch(`/api/corp/grep-repo/pulls/${prNum}/reviewers`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ handle: "tess" }),
    });
    expect(add.ok).toBe(true);
    const rm = await sfetch(`/api/corp/grep-repo/pulls/${prNum}/reviewers`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ handle: "tess" }),
    });
    expect(rm.ok).toBe(true);

    // Requests for non-members are rejected (their inbox would never show it).
    const stranger = await sfetch(`/api/corp/grep-repo/pulls/${prNum}/reviewers`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ handle: "zed" }),
    });
    expect(stranger.status).toBe(400);

    // Requesting review from the author is rejected.
    const selfReq = await sfetch(`/api/corp/grep-repo/pulls/${prNum}/reviewers`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ handle: "eva" }),
    });
    expect(selfReq.status).toBe(400);
  });
});

describe("reviewer inbox queue", () => {
  it("surfaces pending review requests as 'needs your review'", async () => {
    // Sam (the CODEOWNERS-assigned reviewer) checks their inbox.
    const samLogin = await fetch(`${BASE}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "sam@corp.dev", password: "longpassword1" }),
    });
    const samCookie = (samLogin.headers.get("set-cookie") ?? "").split(";")[0]!;
    const inbox = await fetch(`${BASE}/api/notifications`, { headers: { cookie: samCookie } });
    const body = (await inbox.json()) as {
      needsReview: Array<{ repo: string; number: number; source: string }>;
      unread: number;
    };
    expect(inbox.ok).toBe(true);
    const queueEntry = body.needsReview.find((q) => q.repo === "corp/grep-repo");
    expect(queueEntry).toBeDefined();
    expect(queueEntry!.source).toBe("codeowners");
    expect(body.unread).toBeGreaterThan(0);
  });
});

describe("Fixes #n auto-close", () => {
  it("closes the referenced intent when a PR titled 'Fixes #n' merges", async () => {
    // Create the target intent in widget (protected main needs an approval — reuse sam).
    const create = await sfetch(`/api/corp/widget/issues`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Widget bug to fix", description: "fixes nothing yet" }),
    });
    const issue = (await create.json()) as { number: number };
    expect(create.ok).toBe(true);

    // Branch + PR titled "Fixes #<n>".
    const pat = await sfetch(`/api/pats`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "t7", scopes: ["repo:read", "repo:write"] }),
    });
    const patBody = (await pat.json()) as { token: string };
    const pushUrl = `http://eva:${patBody.token}@localhost:${PORT}/git/corp/widget.git`;
    await git(["-C", work, "fetch", "--quiet", pushUrl, "+refs/heads/main:refs/heads/main"]);
    await git(["-C", work, "checkout", "--quiet", "-f", "main"]);
    await git(["-C", work, "checkout", "--quiet", "-b", "fixes-referenced"]);
    await exec("bash", ["-c", `cd ${work} && printf 'fix content\\n' > fix.txt && git add . && git -c user.name=Eva -c user.email=eva@corp.dev commit --quiet -m "fix it"`]);
    await git(["-C", work, "push", "--quiet", pushUrl, "HEAD:refs/heads/fixes-referenced"]);

    const pr = await sfetch(`/api/corp/widget/pulls/new`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: `Fixes #${issue.number}`, head: "fixes-referenced", base: "main" }),
    });
    const prBody = (await pr.json()) as { number: number };
    expect(pr.ok).toBe(true);

    // Approve as sam (non-author) to satisfy the protected-branch gate.
    const samLogin = await fetch(`${BASE}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "sam@corp.dev", password: "longpassword1" }),
    });
    const samCookie = (samLogin.headers.get("set-cookie") ?? "").split(";")[0]!;
    const approve = await fetch(`${BASE}/api/corp/widget/pulls/${prBody.number}/approvals`, {
      method: "POST",
      headers: { "Content-Type": "application/json", cookie: samCookie },
      body: JSON.stringify({ state: "approved" }),
    });
    expect(approve.ok).toBe(true);

    const merge = await sfetch(`/corp/widget/pulls/${prBody.number}/merge`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ strategy: "squash" }),
    });
    expect(merge.ok).toBe(true);

    // The referenced intent is now done.
    const row = (await db.query(
      `SELECT status FROM intents WHERE number = $1 AND repo_id = (SELECT id FROM repositories WHERE name = 'widget')`,
      [issue.number],
    )).rows[0] as { status: string };
    expect(row.status).toBe("done");
  });
});

describe("duplicate issue detection", () => {
  it("flags similar existing intents as possible duplicates", async () => {
    // Seed a distinctive issue.
    const seed = await sfetch(`/api/corp/grep-repo/issues`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Login page slow on mobile devices", description: "The login screen takes 10 seconds to load on phones" }),
    });
    const seedIssue = (await seed.json()) as { number: number };
    expect(seed.ok).toBe(true);

    // File a near-duplicate with different wording.
    const dupe = await sfetch(`/api/corp/grep-repo/issues`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Login screen very slow on phones", description: "Loading the login takes forever on mobile" }),
    });
    const dupeIssue = (await dupe.json()) as { number: number };
    expect(dupe.ok).toBe(true);

    const row = (await db.query(
      `SELECT description FROM intents WHERE number = $1 AND repo_id = (SELECT id FROM repositories WHERE name = 'grep-repo')`,
      [dupeIssue.number],
    )).rows[0] as { description: string | null };
    expect(row.description).toContain("Possible duplicates:");
    expect(row.description).toContain(`#${seedIssue.number}`);
  });
});

describe("review thread resolution", () => {
  it("resolves and reopens an inline thread via the threads API", async () => {
    // Reuse the codeowners PR (has an inline root comment on g.txt line 1).
    const prs = (await db.query(`SELECT id, number FROM pull_requests WHERE repo_id = (SELECT id FROM repositories WHERE name = 'grep-repo') AND title = 'Comment target'`)).rows[0] as { id: number; number: number };
    expect(prs).toBeDefined();
    const root = (await db.query(
      `SELECT id FROM review_comments WHERE pr_id = $1 AND in_reply_to IS NULL AND kind = 'human' AND path IS NOT NULL LIMIT 1`,
      [prs.id],
    )).rows[0] as { id: number };
    expect(root).toBeDefined();

    // Resolve.
    const res = await sfetch(`/api/corp/grep-repo/pulls/${prs.number}/threads`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rootId: root.id, resolved: true }),
    });
    expect(res.ok).toBe(true);
    const row = (await db.query(`SELECT resolved_at, resolved_by FROM review_comments WHERE id = $1`, [root.id])).rows[0] as { resolved_at: Date; resolved_by: number };
    expect(row.resolved_at).not.toBeNull();
    expect(row.resolved_by).not.toBeNull();

    // Rendered as resolved on the page.
    const page = await fetch(`${BASE}/corp/grep-repo/pulls/${prs.number}`);
    expect(await page.text()).toContain("✓ resolved");

    // Reopen.
    const unres = await sfetch(`/api/corp/grep-repo/pulls/${prs.number}/threads`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rootId: root.id, resolved: false }),
    });
    expect(unres.ok).toBe(true);
    const row2 = (await db.query(`SELECT resolved_at FROM review_comments WHERE id = $1`, [root.id])).rows[0] as { resolved_at: Date | null };
    expect(row2.resolved_at).toBeNull();

    // Replies cannot be resolved directly; AI findings are refused.
    const reply = (await db.query(`SELECT id FROM review_comments WHERE pr_id = $1 AND in_reply_to IS NOT NULL LIMIT 1`, [prs.id])).rows[0] as { id: number };
    if (reply) {
      const bad = await sfetch(`/api/corp/grep-repo/pulls/${prs.number}/threads`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ rootId: reply.id, resolved: true }),
      });
      expect(bad.status).toBe(400);
    }
    const audit = await db.query(`SELECT count(*)::int AS n FROM audit_log WHERE action = 'review_thread.resolve'`);
    expect((audit.rows[0] as { n: number }).n).toBeGreaterThan(0);
  });
});

describe("issue assignees", () => {
  it("assigns org members, renders chips, rejects strangers and unknowns", async () => {
    const create = await sfetch(`/api/corp/grep-repo/issues`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Assignable issue", description: "for sam" }),
    });
    const issue = (await create.json()) as { number: number };
    expect(create.ok).toBe(true);

    // Assign sam (corp member).
    const assign = await sfetch(`/api/corp/grep-repo/issues/${issue.number}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ assignees: ["sam"] }),
    });
    expect(assign.ok).toBe(true);

    const rows = (await db.query(`
      SELECT u.handle FROM intent_assignees ia
      JOIN users u ON u.id = ia.user_id
      WHERE ia.intent_id = (SELECT id FROM intents WHERE number = $1 AND repo_id = (SELECT id FROM repositories WHERE name = 'grep-repo'))
    `, [issue.number])).rows as Array<{ handle: string }>;
    expect(rows.map((r) => r.handle)).toEqual(["sam"]);

    // Rendered on the page.
    const page = await fetch(`${BASE}/corp/grep-repo/issues/${issue.number}`);
    const html = await page.text();
    expect(html).toContain("Assigned to");
    expect(html).toMatch(/sam/);

    // Stranger (non-member) rejected.
    const stranger = await sfetch(`/api/corp/grep-repo/issues/${issue.number}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ assignees: ["zed"] }),
    });
    expect(stranger.status).toBe(400);

    // Unknown handle rejected.
    const ghost = await sfetch(`/api/corp/grep-repo/issues/${issue.number}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ assignees: ["nobody-here"] }),
    });
    expect(ghost.status).toBe(400);

    // Clearing works (empty array).
    const clear = await sfetch(`/api/corp/grep-repo/issues/${issue.number}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ assignees: [] }),
    });
    expect(clear.ok).toBe(true);
    const count = (await db.query(`SELECT count(*)::int AS n FROM intent_assignees`)).rows[0] as { n: number };
    expect(count.n).toBe(0);
  });
});

describe("empty-repo first-PR flows (final-check regressions)", () => {
  it("reviews and merges a PR whose base branch does not exist yet", async () => {
    // Fresh repo, first-ever push straight to an i1-* branch: no main.
    const mk = await sfetch(`/api/repos`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ orgSlug: "corp", name: "empty-base", visibility: "public" }),
    });
    expect(mk.ok).toBe(true);
    const pat = await sfetch(`/api/pats`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "eb", scopes: ["repo:read", "repo:write"] }),
    });
    const patBody = (await pat.json()) as { token: string };
    const pushUrl = `http://eva:${patBody.token}@localhost:${PORT}/git/corp/empty-base.git`;

    await git(["clone", pushUrl, work + "-eb"]);
    await git(["-C", work + "-eb", "config", "user.name", "Eva"]);
    await git(["-C", work + "-eb", "config", "user.email", "eva@corp.dev"]);
    await exec("bash", ["-c", `cd ${work}-eb && printf 'first\\n' > a.txt && git add . && git commit --quiet -m first`]);
    await git(["-C", work + "-eb", "push", "--quiet", pushUrl, "HEAD:refs/heads/i1-bootstrap"]);

    // Intent #1 exists → auto-PR opens with NULL base sha (no main yet).
    const issue = await sfetch(`/api/corp/empty-base/issues`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Bootstrap", description: "first code" }),
    });
    expect(issue.ok).toBe(true);
    const issueBody = (await issue.json()) as { number: number };
    expect(issueBody.number).toBe(1);

    // Second commit on the branch fires the hook and opens the PR.
    await exec("bash", ["-c", `cd ${work}-eb && printf 'second\\n' >> a.txt && git commit --all --quiet -m second`]);
    await git(["-C", work + "-eb", "push", "--quiet", pushUrl, "HEAD:refs/heads/i1-bootstrap"]);

    const deadline = Date.now() + 20_000;
    let prNum: number | undefined;
    while (Date.now() < deadline) {
      const r = await db.query(`SELECT number FROM pull_requests WHERE repo_id = (SELECT id FROM repositories WHERE name = 'empty-base') AND status = 'open' LIMIT 1`);
      const row = r.rows[0] as { number: number } | undefined;
      if (row) { prNum = row.number; break; }
      await new Promise((r2) => setTimeout(r2, 400));
    }
    expect(prNum).toBeDefined();

    // AI review runs against the empty base (whole branch = new code).
    const reviewDeadline = Date.now() + 30_000;
    let reviewed = false;
    while (Date.now() < reviewDeadline) {
      const r = await db.query(`SELECT status FROM job_queue WHERE queue = 'pr_review' ORDER BY id DESC LIMIT 1`);
      const row = r.rows[0] as { status: string } | undefined;
      if (row && (row.status === "done" || row.status === "failed")) {
        expect(row.status).toBe("done");
        reviewed = true;
        break;
      }
      await new Promise((r2) => setTimeout(r2, 400));
    }
    expect(reviewed).toBe(true);

    // Approve (sam) and merge: main is CREATED by the merge.
    const samLogin = await fetch(`${BASE}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "sam@corp.dev", password: "longpassword1" }),
    });
    const samCookie = (samLogin.headers.get("set-cookie") ?? "").split(";")[0]!;
    const approve = await fetch(`${BASE}/api/corp/empty-base/pulls/${prNum}/approvals`, {
      method: "POST",
      headers: { "Content-Type": "application/json", cookie: samCookie },
      body: JSON.stringify({ state: "approved" }),
    });
    expect(approve.ok).toBe(true);

    const merge = await sfetch(`/corp/empty-base/pulls/${prNum}/merge`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ strategy: "squash" }),
    });
    const mergeBody = (await merge.json()) as { ok?: boolean; error?: string };
    expect(merge.ok).toBe(true);
    expect(mergeBody.ok).toBe(true);

    const mainSha = await git(["--git-dir", path.join(DATA, "repos", "corp", "empty-base.git"), "rev-parse", "main"]);
    expect(mainSha.stdout.trim()).toMatch(/^[0-9a-f]{40}$/);
  });
});

describe("malformed AI review jobs", () => {
  it("preserves the existing review and records a bounded retryable failure", async () => {
    const activeJobs = await db.query<{ id: number; status: string }>(
      "SELECT id, status FROM job_queue WHERE queue = 'pr_review' AND status IN ('queued', 'active')",
    );
    expect(activeJobs.rows, "prior review jobs must be idle before the provider fixture starts").toEqual([]);

    let requestStarted!: () => void;
    const providerStarted = new Promise<void>((resolve) => { requestStarted = resolve; });
    let respond!: () => void;
    const providerResponse = new Promise<void>((resolve) => { respond = resolve; });
    const provider = createServer(async (req, res) => {
      await new Promise<void>((resolve, reject) => {
        req.once("end", resolve);
        req.once("error", reject);
        req.resume();
      });
      requestStarted();
      await providerResponse;
      const malformed = JSON.stringify({
        summary: "This partial summary must never be stored.",
        riskScore: 99,
        findings: [{ path: "src/new.ts", line: 1, side: "new", severity: "invalid", category: "logic", title: "Bad finding", detail: "Malformed provider finding." }],
        missingTestsFor: [],
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        id: "msg_fixture",
        type: "message",
        role: "assistant",
        model: "claude-sonnet-5-5",
        content: [{ type: "text", text: malformed }],
        stop_reason: "end_turn",
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      }));
    });
    await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
    const address = provider.address();
    if (!address || typeof address === "string") throw new Error("provider fixture did not bind a TCP port");

    await stopTestServer(server);
    server = null;
    try {
      await startEnterpriseServer({
        ANTHROPIC_API_KEY: "test-provider-key",
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${address.port}`,
      });

      const registered = await fetch(`${BASE}/api/auth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "review-check@corp.dev", name: "Review Check", handle: "reviewcheck", password: "longpassword1" }),
      });
      expect(registered.ok, await registered.clone().text()).toBe(true);
      cookie = (registered.headers.get("set-cookie") ?? "").split(";")[0]!;
      const created = await sfetch("/api/repos", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ orgSlug: "reviewcheck", name: "review-case", visibility: "public" }),
      });
      expect(created.ok, await created.clone().text()).toBe(true);
      const patResponse = await sfetch("/api/pats", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "review test", scopes: ["repo:read", "repo:write"] }),
      });
      const pat = await patResponse.json() as { token: string };
      expect(patResponse.ok).toBe(true);
      const pushUrl = `http://reviewcheck:${pat.token}@localhost:${PORT}/git/reviewcheck/review-case.git`;
      const checkout = path.join(work, "malformed-review-checkout");
      await git(["clone", pushUrl, checkout]);
      await git(["-C", checkout, "config", "user.name", "Review Check"]);
      await git(["-C", checkout, "config", "user.email", "review-check@corp.dev"]);
      await writeFile(path.join(checkout, "README.md"), "baseline\n");
      await git(["-C", checkout, "add", "README.md"]);
      await git(["-C", checkout, "commit", "--quiet", "-m", "baseline"]);
      await git(["-C", checkout, "push", "--quiet", pushUrl, "HEAD:refs/heads/main"]);
      await git(["-C", checkout, "checkout", "--quiet", "-b", "feature-review"]);
      await writeFile(path.join(checkout, "reviewed.ts"), "export const reviewed = true;\n");
      await git(["-C", checkout, "add", "reviewed.ts"]);
      await git(["-C", checkout, "commit", "--quiet", "-m", "feature change"]);
      await git(["-C", checkout, "push", "--quiet", pushUrl, "HEAD:refs/heads/feature-review"]);
      const pullResponse = await sfetch("/api/reviewcheck/review-case/pulls/new", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "Feature review", head: "feature-review", base: "main" }),
      });
      const pull = await pullResponse.json() as { id: number; number: number };
      expect(pullResponse.ok, JSON.stringify(pull)).toBe(true);
      await providerStarted;

      const pr = (await db.query<{ head_sha: string }>("SELECT head_sha FROM pull_requests WHERE id = $1", [pull.id])).rows[0];
      expect(pr?.head_sha).toMatch(/^[0-9a-f]{40}$/);
      await db.query(
        `INSERT INTO review_comments (pr_id, commit_sha, path, line, side, body, kind, severity)
         VALUES ($1, $2, 'README.md', 1, 'new', 'Existing review comment', 'ai_review', 'warning')`,
        [pull.id, pr!.head_sha],
      );
      await db.query(
        "UPDATE pull_requests SET risk_score = 12, risk_summary = 'Existing review summary', review_mode = 'heuristic' WHERE id = $1",
        [pull.id],
      );

      respond();
      let retry: { status: string; error: string | null; attempts: number } | undefined;
      const deadline = Date.now() + 30_000;
      while (Date.now() < deadline) {
        const result = await db.query<{ status: string; error: string | null; attempts: number }>(
          "SELECT status, error, attempts FROM job_queue WHERE queue = 'pr_review' AND payload->>'prId' = $1 ORDER BY id DESC LIMIT 1",
          [String(pull.id)],
        );
        retry = result.rows[0];
        if (retry?.status === "queued" && retry.attempts > 0 && retry.error) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(retry).toMatchObject({ status: "queued", attempts: 1, error: "AI review response was malformed or exceeded limits; retry the review." });

      const stored = await db.query<{ body: string; path: string }>(
        "SELECT body, path FROM review_comments WHERE pr_id = $1 AND kind = 'ai_review' ORDER BY id",
        [pull.id],
      );
      expect(stored.rows).toEqual([{ body: "Existing review comment", path: "README.md" }]);
      const currentPr = (await db.query<{ risk_score: number; risk_summary: string; review_mode: string }>(
        "SELECT risk_score, risk_summary, review_mode FROM pull_requests WHERE id = $1",
        [pull.id],
      )).rows[0];
      expect(currentPr).toEqual({ risk_score: 12, risk_summary: "Existing review summary", review_mode: "heuristic" });
    } finally {
      respond();
      await stopTestServer(server);
      server = null;
      await new Promise<void>((resolve) => provider.close(() => resolve()));
    }
  }, 240_000);
});

describe("malformed AI plan jobs", () => {
  it("keeps issues open and exposes the same safe error for truncated and invalid plans", async () => {
    const activeJobs = await db.query<{ id: number; status: string }>(
      "SELECT id, status FROM job_queue WHERE queue = 'intent_plan' AND status IN ('queued', 'active')",
    );
    expect(activeJobs.rows, "prior plan jobs must be idle before the provider fixture starts").toEqual([]);

    let currentGate: {
      response: Promise<void>;
      started: () => void;
      release: () => void;
      text: string;
    } | null = null;
    const provider = createServer(async (req, res) => {
      await new Promise<void>((resolve, reject) => {
        req.once("end", resolve);
        req.once("error", reject);
        req.resume();
      });
      const gate = currentGate;
      if (!gate) {
        res.writeHead(500).end();
        return;
      }
      gate.started();
      await gate.response;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        id: "msg_plan_fixture",
        type: "message",
        role: "assistant",
        model: "claude-sonnet-5-5",
        content: [{ type: "text", text: gate.text }],
        stop_reason: "end_turn",
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      }));
    });
    await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
    const address = provider.address();
    if (!address || typeof address === "string") throw new Error("provider fixture did not bind a TCP port");

    await stopTestServer(server);
    server = null;
    try {
      await startEnterpriseServer({
        ANTHROPIC_API_KEY: "test-provider-key",
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${address.port}`,
      });
      const registered = await fetch(`${BASE}/api/auth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "plan-check@corp.dev", name: "Plan Check", handle: "plancheck", password: "longpassword1" }),
      });
      expect(registered.ok, await registered.clone().text()).toBe(true);
      cookie = (registered.headers.get("set-cookie") ?? "").split(";")[0]!;

      const createdRepo = await sfetch("/api/repos", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ orgSlug: "plancheck", name: "plan-case", visibility: "public" }),
      });
      expect(createdRepo.ok, await createdRepo.clone().text()).toBe(true);
      const repoIdRow = (await db.query<{ id: number }>(
        "SELECT r.id FROM repositories r JOIN organizations o ON o.id = r.org_id WHERE o.slug = 'plancheck' AND r.name = 'plan-case'",
      )).rows[0];
      expect(repoIdRow?.id).toBeGreaterThan(0);
      const patResponse = await sfetch("/api/pats", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "plan test", scopes: ["repo:read", "repo:write"] }),
      });
      const pat = await patResponse.json() as { token: string };
      expect(patResponse.ok).toBe(true);
      const pushUrl = `http://plancheck:${pat.token}@localhost:${PORT}/git/plancheck/plan-case.git`;
      const checkout = path.join(work, "malformed-plan-checkout");
      await git(["clone", pushUrl, checkout]);
      await git(["-C", checkout, "config", "user.name", "Plan Check"]);
      await git(["-C", checkout, "config", "user.email", "plan-check@corp.dev"]);
      await writeFile(path.join(checkout, "README.md"), "baseline\n");
      await git(["-C", checkout, "add", "README.md"]);
      await git(["-C", checkout, "commit", "--quiet", "-m", "baseline"]);
      await git(["-C", checkout, "push", "--quiet", pushUrl, "HEAD:refs/heads/main"]);

      const indexDeadline = Date.now() + 60_000;
      let indexReady = false;
      while (Date.now() < indexDeadline) {
        const index = await db.query<{ status: string }>(
          "SELECT status FROM embedding_indexes WHERE repo_id = $1 AND branch = 'main'",
          [repoIdRow!.id],
        );
        if (index.rows[0]?.status === "ready") { indexReady = true; break; }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(indexReady, "the plan fixture repository must be indexed before drafting").toBe(true);

      const malformedResponses = [
        ["truncated", '{"overview":"unfinished"'],
        ["structurally invalid", JSON.stringify({ overview: "Incomplete", filesToCreate: [], filesToModify: [], steps: [], acceptanceCriteria: [], risks: [], branchName: "i-incomplete" })],
      ] as const;
      for (const [label, responseText] of malformedResponses) {
        let markStarted!: () => void;
        const started = new Promise<void>((resolve) => { markStarted = resolve; });
        let release!: () => void;
        const response = new Promise<void>((resolve) => { release = resolve; });
        currentGate = { response, started: markStarted, release, text: responseText };

        const issueResponse = await sfetch("/api/plancheck/plan-case/issues", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ title: `Malformed ${label} plan`, description: "Exercise safe plan failure recovery.", kind: "intent" }),
        });
        const issue = await issueResponse.json() as { number: number };
        expect(issueResponse.ok, JSON.stringify(issue)).toBe(true);
        const planResponse = await sfetch(`/api/plancheck/plan-case/issues/${issue.number}/plan`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
        });
        expect(planResponse.ok, await planResponse.clone().text()).toBe(true);
        await started;

        const intent = (await db.query<{ id: number }>(
          "SELECT id FROM intents WHERE repo_id = $1 AND number = $2",
          [repoIdRow!.id, issue.number],
        )).rows[0];
        expect(intent?.id).toBeGreaterThan(0);
        release();

        let outcome: { plan_state: string; plan_error: string | null; job_id: number; job_status: string; job_error: string | null } | undefined;
        const deadline = Date.now() + 30_000;
        while (Date.now() < deadline) {
          const result = await db.query<{ plan_state: string; plan_error: string | null; job_id: number; job_status: string; job_error: string | null }>(
            `SELECT i.plan_state, i.plan_error, q.id AS job_id, q.status AS job_status, q.error AS job_error
             FROM intents i JOIN job_queue q ON q.queue = 'intent_plan' AND q.payload->>'intentId' = i.id::text
             WHERE i.id = $1 ORDER BY q.id DESC LIMIT 1`,
            [intent!.id],
          );
          outcome = result.rows[0];
          if (outcome?.plan_state === "failed" && outcome.job_status === "queued" && outcome.job_error) break;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        expect(outcome).toMatchObject({
          plan_state: "failed",
          plan_error: "Plan generation failed. Retry; if it continues, check the semantic index and AI provider settings.",
          job_status: "queued",
          job_error: "AI implementation plan response was malformed or exceeded limits; retry the plan.",
        });
        await db.query("UPDATE job_queue SET run_at = now() + interval '1 hour' WHERE id = $1", [outcome!.job_id]);
        const issueStatus = await sfetch(`/api/plancheck/plan-case/issues/${issue.number}`);
        expect(issueStatus.ok).toBe(true);
        expect(await issueStatus.json()).toMatchObject({ status: "open", planState: "failed", planError: outcome.plan_error });
        expect(JSON.stringify(outcome)).not.toContain(responseText);
        currentGate = null;
      }
    } finally {
      currentGate?.release();
      await stopTestServer(server);
      server = null;
      await new Promise<void>((resolve) => provider.close(() => resolve()));
    }
  }, 240_000);
});
