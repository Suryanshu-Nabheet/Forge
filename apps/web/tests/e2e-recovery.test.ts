import { spawn, spawnSync } from "node:child_process";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { adminDsn, testDbDsn } from "./helpers/db";
import { freePort } from "./free-port";

const exec = promisify(execFile);
const suffix = String(process.pid);
const workerDbName = `forge_recovery_worker_${suffix}`;
const migrationDbName = `forge_recovery_migration_${suffix}`;
const backupDbName = `forge_recovery_backup_${suffix}`;
const upgradeCleanDbName = `forge_recovery_upgrade_clean_${suffix}`;
const upgradePopulatedDbName = `forge_recovery_upgrade_data_${suffix}`;
const restoreDbName = `forge_recovery_restore_${suffix}`;
const workerDbUrl = testDbDsn(workerDbName);
const migrationDbUrl = testDbDsn(migrationDbName);
const backupDbUrl = testDbDsn(backupDbName);
const upgradeCleanDbUrl = testDbDsn(upgradeCleanDbName);
const upgradePopulatedDbUrl = testDbDsn(upgradePopulatedDbName);
const tempRoot = await mkdtemp(path.join(os.tmpdir(), "forge-recovery-e2e-"));
const workers = new Set<ManagedWorker>();
let workerDb: pg.Client;
let heldLock: pg.Client | null = null;

interface ManagedWorker {
  child: ReturnType<typeof spawn>;
  exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  output: string[];
}

beforeAll(async () => {
  if (process.env.CI && !canRunBackupRestore()) {
    throw new Error("CI must provide pg_dump and psql, or a configured Postgres test container with Docker, to exercise paired database and Git backup/restore");
  }
  await createDatabase(workerDbName);
  await createDatabase(migrationDbName);
  await createDatabase(backupDbName);
  await createDatabase(upgradeCleanDbName);
  await createDatabase(upgradePopulatedDbName);
  await exec("pnpm", ["exec", "tsx", "../../packages/db/src/migrate.ts"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      DATABASE_URL: workerDbUrl,
      FORGE_MIGRATIONS_DIR: path.resolve(process.cwd(), "drizzle"),
    },
  });
  workerDb = new pg.Client({ connectionString: workerDbUrl });
  await workerDb.connect();
}, 300_000);

afterAll(async () => {
  await heldLock?.query("ROLLBACK").catch(() => {});
  await heldLock?.end().catch(() => {});
  for (const worker of [...workers]) await stopWorker(worker);
  await workerDb?.end().catch(() => {});
  await dropDatabase(upgradePopulatedDbName);
  await dropDatabase(upgradeCleanDbName);
  await dropDatabase(backupDbName);
  await dropDatabase(restoreDbName);
  await dropDatabase(migrationDbName);
  await dropDatabase(workerDbName);
  await rm(tempRoot, { recursive: true, force: true });
}, 30_000);

describe("production recovery paths", () => {
  it("rolls back a failed migration and applies it on the next boot", async () => {
    const migrationsDir = path.join(tempRoot, "migrations");
    await mkdir(path.join(migrationsDir, "meta"), { recursive: true });
    const journalPath = path.join(migrationsDir, "meta", "_journal.json");
    const basePath = path.join(migrationsDir, "0000_recovery_base.sql");
    const interruptedPath = path.join(migrationsDir, "0001_interrupted.sql");
    await writeFile(journalPath, JSON.stringify({
      version: "7",
      dialect: "postgresql",
      entries: [{ idx: 0, version: "7", when: 1000, tag: "0000_recovery_base", breakpoints: true }],
    }));
    await writeFile(basePath, [
      "CREATE TABLE recovery_baseline (id integer PRIMARY KEY);",
      "--> statement-breakpoint",
      "SELECT pg_sleep(1);",
    ].join("\n"));
    await writeFile(interruptedPath, [
      "CREATE TABLE recovery_partial (id integer PRIMARY KEY);",
      "--> statement-breakpoint",
      "SELECT 1 / 0;",
    ].join("\n"));

    await Promise.all([
      runMigrationProcess(migrationDbUrl, migrationsDir),
      runMigrationProcess(migrationDbUrl, migrationsDir),
    ]);
    await writeFile(journalPath, JSON.stringify({
      version: "7",
      dialect: "postgresql",
      entries: [
        { idx: 0, version: "7", when: 1000, tag: "0000_recovery_base", breakpoints: true },
        { idx: 1, version: "7", when: 2000, tag: "0001_interrupted", breakpoints: true },
      ],
    }));
    await expect(runMigrationProcess(migrationDbUrl, migrationsDir)).rejects.toThrow();

    const inspect = new pg.Client({ connectionString: migrationDbUrl });
    await inspect.connect();
    const afterFailure = await inspect.query<{ baseline: string | null; partial: string | null; applied: number }>(`
      SELECT to_regclass('public.recovery_baseline') AS baseline,
             to_regclass('public.recovery_partial') AS partial,
             (SELECT count(*)::int FROM drizzle.__drizzle_migrations) AS applied
    `);
    expect(afterFailure.rows[0]).toEqual({ baseline: "recovery_baseline", partial: null, applied: 1 });

    await writeFile(interruptedPath, [
      "CREATE TABLE recovery_partial (id integer PRIMARY KEY);",
      "--> statement-breakpoint",
      "INSERT INTO recovery_partial (id) VALUES (1);",
    ].join("\n"));
    await runMigrationProcess(migrationDbUrl, migrationsDir);
    const afterRecovery = await inspect.query<{ partial: string | null; applied: number; rows: number }>(`
      SELECT to_regclass('public.recovery_partial') AS partial,
             (SELECT count(*)::int FROM drizzle.__drizzle_migrations) AS applied,
             (SELECT count(*)::int FROM recovery_partial) AS rows
    `);
    expect(afterRecovery.rows[0]).toEqual({ partial: "recovery_partial", applied: 2, rows: 1 });
    await inspect.end();
  }, 60_000);

  it("upgrades clean and populated databases from the previous migration checkpoint", async () => {
    const migrationsDir = path.resolve(process.cwd(), "drizzle");
    const journalPath = path.join(migrationsDir, "meta", "_journal.json");
    const journal = JSON.parse(await readFile(journalPath, "utf8")) as {
      version: string;
      dialect: string;
      entries: Array<{ idx: number; tag: string; [key: string]: unknown }>;
    };
    const previousReleaseTag = "0018_active_plan_intent_index";
    const previousReleaseIndex = journal.entries.findIndex((entry) => entry.tag === previousReleaseTag);
    expect(previousReleaseIndex).toBeGreaterThanOrEqual(0);

    const previousDir = path.join(tempRoot, "previous-release-migrations");
    await mkdir(path.join(previousDir, "meta"), { recursive: true });
    const previousEntries = journal.entries.slice(0, previousReleaseIndex + 1);
    for (const entry of previousEntries) {
      await writeFile(
        path.join(previousDir, `${entry.tag}.sql`),
        await readFile(path.join(migrationsDir, `${entry.tag}.sql`)),
      );
    }
    await writeFile(
      path.join(previousDir, "meta", "_journal.json"),
      JSON.stringify({ ...journal, entries: previousEntries }, null, 2),
    );

    await runMigrationProcess(upgradeCleanDbUrl, previousDir);
    await runMigrationProcess(upgradePopulatedDbUrl, previousDir);

    const oldDatabase = new pg.Client({ connectionString: upgradePopulatedDbUrl });
    await oldDatabase.connect();
    let boundaryJobId: number | null = null;
    try {
      const user = await oldDatabase.query<{ id: number }>(
        "INSERT INTO users (email, name, handle, password_hash) VALUES ($1, $2, $3, $4) RETURNING id",
        ["upgrade@forge.test", "Upgrade User", "upgrade-user", "test-hash"],
      );
      await oldDatabase.query(
        "INSERT INTO organizations (slug, name, owner_id) VALUES ($1, $2, $3)",
        ["upgrade-org", "Upgrade Org", user.rows[0]!.id],
      );
      const boundaryJob = await oldDatabase.query<{ id: number }>(`
        INSERT INTO job_queue (queue, payload, status, attempts, max_attempts)
        VALUES ('intent_plan', $1, 'queued', 2147483646, 2147483647)
        RETURNING id
      `, [{ repoId: 2_147_483_647, intentId: 2_147_483_647 }]);
      boundaryJobId = boundaryJob.rows[0]!.id;
    } finally {
      await oldDatabase.end();
    }

    await runMigrationProcess(upgradeCleanDbUrl, migrationsDir);
    await runMigrationProcess(upgradePopulatedDbUrl, migrationsDir);

    const clean = new pg.Client({ connectionString: upgradeCleanDbUrl });
    const populated = new pg.Client({ connectionString: upgradePopulatedDbUrl });
    await Promise.all([clean.connect(), populated.connect()]);
    try {
      const expectedMigrations = journal.entries.length;
      for (const database of [clean, populated]) {
        const migrations = await database.query<{ count: number }>(
          "SELECT count(*)::int AS count FROM drizzle.__drizzle_migrations",
        );
        expect(migrations.rows[0]?.count).toBe(expectedMigrations);

        const stagingTable = await database.query<{ name: string | null }>(
          "SELECT to_regclass('public.embedding_index_staging') AS name",
        );
        expect(stagingTable.rows[0]?.name).toBe("embedding_index_staging");

        const indexes = await database.query<{ indexname: string }>(
          "SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'embedding_index_staging'",
        );
        expect(indexes.rows.map((row) => row.indexname)).toEqual(expect.arrayContaining([
          "embedding_index_staging_branch_job_idx",
          "embedding_index_staging_job_id_idx",
        ]));
      }

      const cleanUsers = await clean.query<{ count: number }>("SELECT count(*)::int AS count FROM users");
      expect(cleanUsers.rows[0]?.count).toBe(0);
      const preserved = await populated.query<{ email: string; slug: string }>(`
        SELECT users.email, organizations.slug
        FROM users
        JOIN organizations ON organizations.owner_id = users.id
        WHERE users.email = $1
      `, ["upgrade@forge.test"]);
      expect(preserved.rows).toEqual([{ email: "upgrade@forge.test", slug: "upgrade-org" }]);

      expect(boundaryJobId).not.toBeNull();
      const boundaryId = boundaryJobId!;
      const beforeClaim = await populated.query<{ status: string; attempts: number; max_attempts: number }>(
        "SELECT status, attempts, max_attempts FROM job_queue WHERE id = $1",
        [boundaryId],
      );
      expect(beforeClaim.rows).toEqual([{ status: "queued", attempts: 2_147_483_646, max_attempts: 2_147_483_647 }]);

      const worker = startWorker(3_000, { DATABASE_URL: upgradePopulatedDbUrl });
      try {
        await waitFor(async () => {
          const current = await populated.query<{ status: string; attempts: number }>(
            "SELECT status, attempts FROM job_queue WHERE id = $1",
            [boundaryId],
          );
          return current.rows[0];
        }, (current) => current?.status === "failed" && current.attempts === 2_147_483_647,
        "migrated boundary job to fail at the int32 attempt limit", 30_000);
        const runs = await populated.query<{ count: number; status: string | null; error: string | null }>(`
          SELECT count(*)::int AS count, min(status) AS status, min(error) AS error
          FROM job_runs WHERE job_queue_id = $1
        `, [boundaryId]);
        expect(runs.rows[0]).toMatchObject({ count: 1, status: "failed" });
        expect(runs.rows[0]?.error).toContain("intent 2147483647 not found");
      } finally {
        await stopWorker(worker);
      }
    } finally {
      await Promise.all([clean.end(), populated.end()]);
    }
  }, 180_000);

  it("renews live worker leases, recovers a killed worker, retries jobs, and safely shares work across workers", async () => {
    const leaseMs = 3_000;
    const crashQueue = "qa_answer";
    const crashMarker = `crash-${suffix}`;
    const crashJob = await workerDb.query<{ id: number }>(`
      INSERT INTO job_queue (queue, payload, max_attempts)
      VALUES ($1, $2, 2) RETURNING id
    `, [crashQueue, { repoId: 999999, branch: "main", question: "recovery probe", askerId: null, marker: crashMarker }]);
    const crashJobId = crashJob.rows[0]!.id;

    const lock = new pg.Client({ connectionString: workerDbUrl });
    await lock.connect();
    heldLock = lock;
    await lock.query("BEGIN");
    await lock.query("LOCK TABLE embedding_indexes IN ACCESS EXCLUSIVE MODE");
    const firstWorker = startWorker(leaseMs);
    const blockedJob = await waitFor(async () => {
      const row = await workerDb.query<{ status: string; attempts: number; locked_by: string | null }>(
        "SELECT status, attempts, locked_by FROM job_queue WHERE id = $1",
        [crashJobId],
      );
      const activity = await workerDb.query<{ blocked: boolean }>(`
        SELECT EXISTS (
          SELECT 1 FROM pg_stat_activity
          WHERE application_name = 'forge' AND datname = current_database()
            AND wait_event_type = 'Lock' AND query ILIKE 'select %embedding_indexes%'
        ) AS blocked
      `);
      return { job: row.rows[0], blocked: activity.rows[0]?.blocked ?? false };
    }, (state) => state.job?.status === "active" && state.blocked, "worker blocked while reading the semantic index");
    expect(blockedJob.job?.attempts).toBe(1);

    // Wait across multiple lease periods. The active job must stay owned by
    // the first worker while its run insert is blocked by the test lock.
    await delay(leaseMs * 2);
    const liveLease = await workerDb.query<{ locked_by: string | null; attempts: number; age_ms: number }>(`
      SELECT locked_by, attempts, extract(epoch FROM (now() - locked_at)) * 1000 AS age_ms
      FROM job_queue WHERE id = $1
    `, [crashJobId]);
    expect(liveLease.rows[0]?.locked_by).toBe(blockedJob.job?.locked_by);
    expect(liveLease.rows[0]?.attempts).toBe(1);
    expect(Number(liveLease.rows[0]?.age_ms)).toBeLessThan(leaseMs);

    const metricsPort = await freePort();
    const replacement = startWorker(leaseMs, { FORGE_WORKER_METRICS_PORT: String(metricsPort) });
    await waitForOutput(replacement, "[worker:");
    await delay(leaseMs);
    const stillSingleOwner = await workerDb.query<{ locked_by: string | null; attempts: number }>(
      "SELECT locked_by, attempts FROM job_queue WHERE id = $1",
      [crashJobId],
    );
    expect(stillSingleOwner.rows[0]).toEqual({ locked_by: blockedJob.job?.locked_by, attempts: 1 });

    firstWorker.child.kill("SIGKILL");
    await firstWorker.exit;
    workers.delete(firstWorker);
    await lock.query("ROLLBACK");
    await lock.end();
    heldLock = null;

    await waitFor(async () => {
      const row = await workerDb.query<{ status: string; attempts: number; locked_by: string | null }>(
        "SELECT status, attempts, locked_by FROM job_queue WHERE id = $1",
        [crashJobId],
      );
      return row.rows[0];
    }, (row) => row?.status === "failed", "replacement worker to recover the killed job", 30_000);
    const recovered = await workerDb.query<{ status: string; attempts: number; locked_by: string | null; runs: number; running_runs: number }>(`
      SELECT jq.status, jq.attempts, jq.locked_by,
             (SELECT count(*)::int FROM job_runs jr WHERE jr.job_queue_id = jq.id) AS runs,
             (SELECT count(*)::int FROM job_runs jr WHERE jr.job_queue_id = jq.id AND jr.status = 'running') AS running_runs
      FROM job_queue jq WHERE jq.id = $1
    `, [crashJobId]);
    expect(recovered.rows[0]).toMatchObject({ status: "failed", attempts: 2, locked_by: null, running_runs: 0 });
    expect(recovered.rows[0]?.runs).toBeGreaterThanOrEqual(1);
    const leaseMetrics = await waitFor(
      async () => fetch(`http://127.0.0.1:${metricsPort}/metrics`).then((response) => response.text()).catch(() => ""),
      (body) => body.includes('forge_worker_expired_job_leases_total{queue="qa_answer"} 1'),
      "worker lease expiration metric",
      10_000,
    );
    expect(leaseMetrics).not.toContain(crashMarker);
    expect(leaseMetrics).not.toMatch(/\{[^}]*\b(?:job_id|repo_id|payload|user_id)=/i);
    await stopWorker(replacement);

    const multiQueue = "qa_answer";
    const multiMarker = `multi-${suffix}`;
    await workerDb.query(`
      INSERT INTO job_queue (queue, payload, max_attempts)
      SELECT $1, jsonb_build_object(
        'repoId', 999999, 'branch', 'main', 'question', 'recovery probe',
        'askerId', NULL, 'marker', $2::text, 'sequence', n
      ), 1
      FROM generate_series(1, 24) AS n
    `, [multiQueue, multiMarker]);
    const workerA = startWorker(leaseMs);
    const workerB = startWorker(leaseMs);
    await waitFor(async () => {
      const results = await workerDb.query<{ total: number; terminal: number; attempts: number; run_rows: number }>(`
        SELECT count(*)::int AS total,
               count(*) FILTER (WHERE jq.status = 'failed')::int AS terminal,
               coalesce(sum(jq.attempts), 0)::int AS attempts,
               (SELECT count(*)::int FROM job_runs jr
                JOIN job_queue q ON q.id = jr.job_queue_id
                WHERE q.queue = $1 AND q.payload->>'marker' = $2) AS run_rows
        FROM job_queue jq WHERE jq.queue = $1 AND jq.payload->>'marker' = $2
      `, [multiQueue, multiMarker]);
      return results.rows[0];
    }, (result) => result?.total === 24 && result.terminal === 24, "all jobs to finish across two workers");
    const multiResult = await workerDb.query<{ jobs: number; attempts: number; runs: number; unclaimed: number }>(`
      SELECT count(*)::int AS jobs,
             coalesce(sum(jq.attempts), 0)::int AS attempts,
             (SELECT count(*)::int FROM job_runs jr
              JOIN job_queue q ON q.id = jr.job_queue_id
              WHERE q.queue = $1 AND q.payload->>'marker' = $2) AS runs,
             count(*) FILTER (WHERE jq.locked_by IS NOT NULL)::int AS unclaimed
      FROM job_queue jq WHERE jq.queue = $1 AND jq.payload->>'marker' = $2
    `, [multiQueue, multiMarker]);
    expect(multiResult.rows[0]).toEqual({ jobs: 24, attempts: 24, runs: 24, unclaimed: 0 });

    const retryQueue = "qa_answer";
    const retryMarker = `retry-${suffix}`;
    const retry = await workerDb.query<{ id: number }>(`
      INSERT INTO job_queue (queue, payload, max_attempts)
      VALUES ($1, $2, 2) RETURNING id
    `, [retryQueue, { repoId: 999999, branch: "main", question: "retry probe", askerId: null, marker: retryMarker }]);
    await waitFor(async () => {
      const row = await workerDb.query<{ status: string }>("SELECT status FROM job_queue WHERE id = $1", [retry.rows[0]!.id]);
      return row.rows[0]?.status;
    }, (status) => status === "failed", "job retry to reach its max attempts", 30_000);
    const retryResult = await workerDb.query<{ status: string; attempts: number; locked_by: string | null; runs: number; retry_delay_ms: number }>(`
      SELECT jq.status, jq.attempts, jq.locked_by,
             (SELECT count(*)::int FROM job_runs jr WHERE jr.job_queue_id = jq.id) AS runs,
             (SELECT extract(epoch FROM (max(jr.started_at) - min(jr.started_at))) * 1000
              FROM job_runs jr WHERE jr.job_queue_id = jq.id) AS retry_delay_ms
      FROM job_queue jq WHERE jq.id = $1
      GROUP BY jq.id
    `, [retry.rows[0]!.id]);
    expect(retryResult.rows[0]?.status).toBe("failed");
    expect(retryResult.rows[0]?.attempts).toBe(2);
    expect(retryResult.rows[0]?.locked_by).toBeNull();
    expect(retryResult.rows[0]?.runs).toBe(2);
    expect(Number(retryResult.rows[0]?.retry_delay_ms)).toBeGreaterThanOrEqual(1_800);
    await stopWorker(workerA);
    await stopWorker(workerB);
  }, 90_000);

  it("recovers a killed review after comments were saved without duplicating the visible review", async () => {
    const storageRoot = path.join(tempRoot, "worker-storage");
    const repo = await createIndexRaceRepository(storageRoot, "review-recovery", {
      "src/auth.ts": 'export const apiKey = "committed-secret-value";\n',
    });
    const pull = await workerDb.query<{ id: number }>(`
      INSERT INTO pull_requests (repo_id, number, title, base_branch, head_branch, head_sha)
      VALUES ($1, 1, 'Review recovery', 'missing-base', 'main', $2)
      RETURNING id
    `, [repo.id, repo.commitSha]);
    const prId = pull.rows[0]!.id;
    const queued = await workerDb.query<{ id: number }>(`
      INSERT INTO job_queue (queue, payload, max_attempts)
      VALUES ('pr_review', $1, 2) RETURNING id
    `, [{ repoId: repo.id, prId }]);
    const jobId = queued.rows[0]!.id;
    await workerDb.query(
      "UPDATE job_queue SET status = 'failed', locked_at = NULL, locked_by = NULL WHERE status = 'queued' AND id <> $1",
      [jobId],
    );
    const leaseMs = 3_000;
    const reviewLock = new pg.Client({ connectionString: workerDbUrl });
    await reviewLock.connect();
    await reviewLock.query("BEGIN");
    // KEY SHARE locks required by job_runs' foreign keys must proceed; block
    // the worker only at its final, non-key pull-request update.
    await reviewLock.query("SELECT id FROM pull_requests WHERE id = $1 FOR NO KEY UPDATE", [prId]);
    heldLock = reviewLock;

    const firstWorker = startWorker(leaseMs, { ANTHROPIC_API_KEY: "" });
    try {
      await waitFor(async () => {
        const comments = await workerDb.query<{ id: number; body: string }>(`
          SELECT id, body FROM review_comments WHERE pr_id = $1 AND kind = 'ai_review' ORDER BY id
        `, [prId]);
        const job = await workerDb.query<{ status: string; error: string | null }>(
          "SELECT status, error FROM job_queue WHERE id = $1", [jobId],
        );
        const runs = await workerDb.query<{ status: string; error: string | null }>(
          "SELECT status, error FROM job_runs WHERE job_queue_id = $1 ORDER BY id", [jobId],
        );
        const update = await workerDb.query<{ blocked: boolean }>(`
          SELECT EXISTS (
            SELECT 1 FROM pg_stat_activity
            WHERE application_name = 'forge' AND datname = current_database()
              AND wait_event_type = 'Lock' AND query ILIKE 'update %pull_requests%'
          ) AS blocked
        `);
        return {
          comments: comments.rows,
          blocked: update.rows[0]?.blocked ?? false,
          job: job.rows[0],
          runs: runs.rows,
          workerOutput: firstWorker.output.join("").slice(-3_000),
        };
      }, (state) => state.comments.length > 0 && state.blocked,
      "review comments committed while the worker waits to update its pull request", 30_000);

      const beforeCrash = await workerDb.query<{ body: string; path: string; line: number | null }>(`
        SELECT body, path, line FROM review_comments WHERE pr_id = $1 AND kind = 'ai_review' ORDER BY id
      `, [prId]);
      expect(beforeCrash.rows.some((comment) => comment.body.includes("Hard-coded secret"))).toBe(true);
      expect(new Set(beforeCrash.rows.map((comment) => `${comment.path}:${comment.line}:${comment.body}`)).size)
        .toBe(beforeCrash.rows.length);

      firstWorker.child.kill("SIGKILL");
      const firstExit = await firstWorker.exit;
      expect(firstExit.signal).toBe("SIGKILL");
      workers.delete(firstWorker);
      await reviewLock.query("ROLLBACK");
      await reviewLock.end();
      heldLock = null;

      const replacement = startWorker(leaseMs, { ANTHROPIC_API_KEY: "" });
      try {
        await waitFor(async () => {
          const result = await workerDb.query<{ status: string; attempts: number }>(
            "SELECT status, attempts FROM job_queue WHERE id = $1", [jobId],
          );
          return result.rows[0];
        }, (row) => row?.status === "done", "replacement worker to finish the recovered review", 30_000);

        const afterRetry = await workerDb.query<{ body: string; path: string; line: number | null }>(`
          SELECT body, path, line FROM review_comments WHERE pr_id = $1 AND kind = 'ai_review' ORDER BY id
        `, [prId]);
        expect(afterRetry.rows).toHaveLength(beforeCrash.rows.length);
        expect(afterRetry.rows).toEqual(expect.arrayContaining(beforeCrash.rows));
        expect(new Set(afterRetry.rows.map((comment) => `${comment.path}:${comment.line}:${comment.body}`)).size)
          .toBe(afterRetry.rows.length);
        const runs = await workerDb.query<{ total: number; failed: number; done: number; running: number }>(`
          SELECT count(*)::int AS total,
                 count(*) FILTER (WHERE status = 'failed')::int AS failed,
                 count(*) FILTER (WHERE status = 'done')::int AS done,
                 count(*) FILTER (WHERE status = 'running')::int AS running
          FROM job_runs WHERE job_queue_id = $1
        `, [jobId]);
        expect(runs.rows[0]).toEqual({ total: 2, failed: 1, done: 1, running: 0 });
      } finally {
        await stopWorker(replacement);
      }
    } finally {
      await reviewLock.query("ROLLBACK").catch(() => {});
      await reviewLock.end().catch(() => {});
      heldLock = null;
      if (firstWorker.child.exitCode === null && firstWorker.child.signalCode === null) {
        await stopWorker(firstWorker);
      }
    }
  }, 60_000);

  it("fails malformed and unknown persisted jobs once with observable diagnostics", async () => {
    const invalidQueue = await workerDb.query<{ id: number }>(`
      INSERT INTO job_queue (queue, payload, max_attempts)
      VALUES ('intent_plan', $1, 5) RETURNING id
    `, [{ repoId: "not-an-id", intentId: 2 }]);
    const unknownQueue = await workerDb.query<{ id: number }>(`
      INSERT INTO job_queue (queue, payload, max_attempts)
      VALUES ('unrecognized_queue', '{}', 5) RETURNING id
    `);
    const metricsPort = await freePort();
    const worker = startWorker(3_000, { FORGE_WORKER_METRICS_PORT: String(metricsPort) });
    try {
      const ids = [invalidQueue.rows[0]!.id, unknownQueue.rows[0]!.id];
      await waitFor(async () => {
        const result = await workerDb.query<{ count: number }>(
          "SELECT count(*)::int AS count FROM job_queue WHERE id = ANY($1::int[]) AND status = 'failed' AND error IS NOT NULL",
          [ids],
        );
        return result.rows[0]?.count;
      }, (count) => count === 2, "invalid and unknown queue jobs to fail", 30_000);

      const jobs = await workerDb.query<{ id: number; queue: string; attempts: number; error: string | null }>(
        "SELECT id, queue, attempts, error FROM job_queue WHERE id = ANY($1::int[]) ORDER BY id",
        [ids],
      );
      expect(jobs.rows).toMatchObject([
        { queue: "intent_plan", attempts: 1 },
        { queue: "unrecognized_queue", attempts: 1 },
      ]);
      expect(jobs.rows[0]?.error).toContain("repoId must be a positive integer");
      expect(jobs.rows[1]?.error).toContain("unknown job queue");

      const runs = await workerDb.query<{ type: string; status: string; error: string | null }>(
        "SELECT type, status, error FROM job_runs WHERE job_queue_id = ANY($1::int[]) ORDER BY job_queue_id",
        [ids],
      );
      expect(runs.rows).toMatchObject([
        { type: "intent_plan", status: "failed" },
        { type: "unknown", status: "failed" },
      ]);
      expect(runs.rows[0]?.error).toContain("repoId must be a positive integer");
      expect(runs.rows[1]?.error).toContain("unknown job queue");
      const malformedMetrics = await waitFor(
        async () => fetch(`http://127.0.0.1:${metricsPort}/metrics`).then((response) => response.text()).catch(() => ""),
        (body) => body.includes('forge_worker_malformed_persisted_jobs_total{queue="intent_plan",stage="payload"} 1')
          && body.includes('forge_worker_malformed_persisted_jobs_total{queue="unknown",stage="payload"} 1'),
        "worker malformed payload metrics",
        10_000,
      );
      expect(malformedMetrics).not.toContain("not-an-id");
      expect(malformedMetrics).not.toContain("unrecognized_queue");
      expect(malformedMetrics).not.toMatch(/\{[^}]*\b(?:job_id|repo_id|payload|user_id)=/i);
    } finally {
      await stopWorker(worker);
    }
  }, 45_000);

  it("writes one terminal diagnostic per malformed claim row across two workers", async () => {
    const malformed = await workerDb.query<{ id: number }>(`
      INSERT INTO job_queue (queue, payload, max_attempts)
      SELECT '   ', jsonb_build_object('repoId', 1, 'intentId', n), 5
      FROM generate_series(1, 24) AS n
      RETURNING id
    `);
    const ids = malformed.rows.map((row) => row.id);
    const workerA = startWorker(3_000);
    const workerB = startWorker(3_000);

    try {
      await waitFor(async () => {
        const result = await workerDb.query<{ terminal: number }>(`
          SELECT count(*)::int AS terminal
          FROM job_queue
          WHERE id = ANY($1::int[]) AND status = 'failed' AND error IS NOT NULL
        `, [ids]);
        return result.rows[0]?.terminal;
      }, (terminal) => terminal === ids.length, "two workers to terminalize every malformed claim row", 30_000);

      const result = await workerDb.query<{
        id: number;
        status: string;
        attempts: number;
        locked_by: string | null;
        diagnostic_runs: number;
        running_runs: number;
      }>(`
        SELECT jq.id, jq.status, jq.attempts, jq.locked_by,
               (SELECT count(*)::int FROM job_runs jr
                WHERE jr.job_queue_id = jq.id AND jr.status = 'failed'
                  AND jr.payload ? 'invalidClaimFields') AS diagnostic_runs,
               (SELECT count(*)::int FROM job_runs jr
                WHERE jr.job_queue_id = jq.id AND jr.status = 'running') AS running_runs
        FROM job_queue jq
        WHERE jq.id = ANY($1::int[])
        ORDER BY jq.id
      `, [ids]);
      expect(result.rows).toHaveLength(ids.length);
      for (const row of result.rows) {
        expect(row).toMatchObject({
          status: "failed",
          attempts: 1,
          locked_by: null,
          diagnostic_runs: 1,
          running_runs: 0,
        });
      }
    } finally {
      await stopWorker(workerA);
      await stopWorker(workerB);
      await workerDb.query("DELETE FROM job_queue WHERE id = ANY($1::int[])", [ids]);
    }
  }, 60_000);

  it("terminalizes queued rows with invalid attempt counters before claiming", async () => {
    const malformed = await workerDb.query<{ id: number }>(`
      INSERT INTO job_queue (queue, payload, attempts, max_attempts)
      VALUES ('intent_plan', $1, -1, 0) RETURNING id
    `, [{ repoId: 1, intentId: 1 }]);
    const overflow = await workerDb.query<{ id: number }>(`
      INSERT INTO job_queue (queue, payload, attempts, max_attempts)
      VALUES ('intent_plan', $1, 2147483647, 2147483647) RETURNING id
    `, [{ repoId: 1, intentId: 1 }]);
    const ids = [malformed.rows[0]!.id, overflow.rows[0]!.id];
    const metricsPort = await freePort();
    const worker = startWorker(3_000, { FORGE_WORKER_METRICS_PORT: String(metricsPort) });

    try {
      await waitFor(async () => {
        const rows = await workerDb.query<{ count: number }>(
          "SELECT count(*)::int AS count FROM job_queue WHERE id = ANY($1::int[]) AND status = 'failed'",
          [ids],
        );
        return rows.rows[0]?.count;
      }, (count) => count === 2, "malformed counter rows to reach a terminal state", 30_000);

      const jobs = await workerDb.query<{ status: string; attempts: number; max_attempts: number; locked_by: string | null; error: string | null }>(
        "SELECT status, attempts, max_attempts, locked_by, error FROM job_queue WHERE id = ANY($1::int[]) ORDER BY id",
        [ids],
      );
      expect(jobs.rows).toMatchObject([
        { status: "failed", attempts: -1, max_attempts: 0, locked_by: null, error: "invalid queued job row: attempts, maxAttempts" },
        { status: "failed", attempts: 2_147_483_647, max_attempts: 2_147_483_647, locked_by: null, error: "invalid queued job row: attempts" },
      ]);
      const runs = await workerDb.query<{ job_queue_id: number; status: string; type: string; payload: { invalidClaimFields?: string[] } }>(
        "SELECT job_queue_id, status, type, payload FROM job_runs WHERE job_queue_id = ANY($1::int[]) ORDER BY job_queue_id",
        [ids],
      );
      expect(runs.rows).toEqual([
        { job_queue_id: ids[0], status: "failed", type: "intent_plan", payload: { invalidClaimFields: ["attempts", "maxAttempts"] } },
        { job_queue_id: ids[1], status: "failed", type: "intent_plan", payload: { invalidClaimFields: ["attempts"] } },
      ]);
      const counterMetrics = await waitFor(
        async () => fetch(`http://127.0.0.1:${metricsPort}/metrics`).then((response) => response.text()).catch(() => ""),
        (body) => body.includes('forge_worker_malformed_persisted_jobs_total{queue="intent_plan",stage="attempt_counters"} 2'),
        "malformed attempt-counter metrics",
        10_000,
      );
      expect(counterMetrics).not.toContain("2147483647");
    } finally {
      await stopWorker(worker);
      await workerDb.query("DELETE FROM job_queue WHERE id = ANY($1::int[])", [ids]);
    }
  }, 45_000);

  it("cleans malformed rows in bounded batches without starving valid queued work", async () => {
    const malformed = await workerDb.query<{ id: number }>(`
      INSERT INTO job_queue (queue, payload, attempts, max_attempts)
      SELECT 'intent_plan', $1, -1, 0
      FROM generate_series(1, 12)
      RETURNING id
    `, [{ repoId: 1, intentId: 1 }]);
    const healthy = await workerDb.query<{ id: number }>(`
      INSERT INTO job_queue (queue, payload, max_attempts)
      VALUES ('qa_answer', $1, 1) RETURNING id
    `, [{ repoId: 2_147_483_647, branch: "main", question: "progress probe", askerId: null }]);
    const ids = malformed.rows.map((row) => row.id);
    const worker = startWorker(3_000, { FORGE_JOB_CONCURRENCY: "1" });

    try {
      await waitFor(async () => {
        const rows = await workerDb.query<{ failed_malformed: number; healthy_terminal: boolean }>(`
          SELECT count(*) FILTER (WHERE id = ANY($1::int[]) AND status = 'failed')::int AS failed_malformed,
                 bool_or(id = $2 AND status IN ('done', 'failed') AND attempts = 1) AS healthy_terminal
          FROM job_queue
          WHERE id = ANY($1::int[]) OR id = $2
        `, [ids, healthy.rows[0]!.id]);
        return rows.rows[0];
      }, (state) => state?.failed_malformed === ids.length && state.healthy_terminal === true,
      "all malformed rows to be diagnosed while valid queued work completes", 30_000);

      const healthyRun = await workerDb.query<{ error: string | null; payload: { invalidClaimFields?: string[] } }>(
        "SELECT error, payload FROM job_runs WHERE job_queue_id = $1 ORDER BY id DESC LIMIT 1",
        [healthy.rows[0]!.id],
      );
      expect(healthyRun.rows).toHaveLength(1);
      expect(healthyRun.rows[0]?.payload).not.toHaveProperty("invalidClaimFields");
    } finally {
      await stopWorker(worker);
      await workerDb.query("DELETE FROM job_queue WHERE id = ANY($1::int[])", [[...ids, healthy.rows[0]!.id]]);
    }
  }, 45_000);

  it("cleans staged vectors for terminal jobs while preserving live and queued work", async () => {
    const repo = await createIndexRaceRepository(path.join(tempRoot, "worker-storage"), "staging-janitor");
    const payload = { repoId: repo.id, branch: "main", commitSha: repo.commitSha };
    const terminal = await workerDb.query<{ id: number }>(
      "INSERT INTO job_queue (queue, payload, status, max_attempts) VALUES ('semantic_index', $1, 'failed', 1) RETURNING id",
      [payload],
    );
    const active = await workerDb.query<{ id: number }>(
      "INSERT INTO job_queue (queue, payload, status, attempts, max_attempts, locked_at, locked_by) VALUES ('semantic_index', $1, 'active', 1, 2, now(), 'live-worker') RETURNING id",
      [payload],
    );
    const queued = await workerDb.query<{ id: number }>(
      "INSERT INTO job_queue (queue, payload, status, run_at) VALUES ('semantic_index', $1, 'queued', now() + interval '1 hour') RETURNING id",
      [payload],
    );
    for (const jobId of [terminal.rows[0]!.id, active.rows[0]!.id, queued.rows[0]!.id]) {
      await workerDb.query(
        "INSERT INTO embedding_index_staging (job_id, repo_id, branch, path, line_start, line_end, kind, content, embedding) VALUES ($1, $2, 'main', 'src-index.ts', 1, 1, 'text', 'partial staged vector', ARRAY[1::real])",
        [jobId, repo.id],
      );
    }

    const worker = startWorker(30_000);
    try {
      await waitForOutput(worker, "[worker:");
      await waitFor(async () => {
        const row = await workerDb.query<{ count: number }>(
          "SELECT count(*)::int AS count FROM embedding_index_staging WHERE job_id = $1",
          [terminal.rows[0]!.id],
        );
        return row.rows[0]?.count;
      }, (count) => count === 0, "terminal job staging data to be cleaned");

      const live = await workerDb.query<{ id: number; status: string; staged: number }>(
        "SELECT q.id, q.status, (SELECT count(*)::int FROM embedding_index_staging s WHERE s.job_id = q.id) AS staged FROM job_queue q WHERE q.id = ANY($1::int[]) ORDER BY q.id",
        [[terminal.rows[0]!.id, active.rows[0]!.id, queued.rows[0]!.id]],
      );
      expect(live.rows).toEqual([
        { id: terminal.rows[0]!.id, status: "failed", staged: 0 },
        { id: active.rows[0]!.id, status: "active", staged: 1 },
        { id: queued.rows[0]!.id, status: "queued", staged: 1 },
      ]);
    } finally {
      await stopWorker(worker);
      const fixtureJobIds = [terminal.rows[0]!.id, active.rows[0]!.id, queued.rows[0]!.id];
      await workerDb.query("DELETE FROM embedding_index_staging WHERE job_id = ANY($1::int[])", [fixtureJobIds]);
      await workerDb.query("DELETE FROM job_runs WHERE job_queue_id = ANY($1::int[])", [fixtureJobIds]);
      await workerDb.query("DELETE FROM job_queue WHERE id = ANY($1::int[])", [fixtureJobIds]);
    }
  }, 45_000);

  it("rejects malformed persisted Q&A rows with rebuild guidance and no futile retry", async () => {
    const repo = await createIndexRaceRepository(path.join(tempRoot, "worker-storage"), "malformed-qna");
    await workerDb.query(
      "INSERT INTO branches (repo_id, name, commit_sha, is_default) VALUES ($1, 'main', $2, true)",
      [repo.id, repo.commitSha],
    );
    await workerDb.query(
      "INSERT INTO embedding_indexes (repo_id, branch, commit_sha, provider_key, model, dimension, status) VALUES ($1, 'main', $2, 'local-hash-v1', 'local-hash-v1', 256, 'ready')",
      [repo.id, repo.commitSha],
    );
    await workerDb.query(
      "INSERT INTO embeddings (repo_id, branch, path, line_start, line_end, symbol, kind, content, embedding) VALUES ($1, 'main', '', 1, 1, NULL, 'text', 'malformed fixture path', ARRAY[1::real] || array_fill(0::real, ARRAY[255]))",
      [repo.id],
    );
    const queued = await workerDb.query<{ id: number }>(
      "INSERT INTO job_queue (queue, payload, max_attempts) VALUES ('qa_answer', $1, 5) RETURNING id",
      [{ repoId: repo.id, branch: "main", question: "Where is authentication handled?", askerId: null }],
    );

    const worker = startWorker(30_000, {
      FORGE_EMBEDDINGS_URL: "",
      FORGE_EMBEDDINGS_MODEL: "",
      FORGE_EMBEDDINGS_DIM: "",
    });
    try {
      await waitForOutput(worker, "[worker:");
      await waitFor(async () => {
        const row = await workerDb.query<{ status: string }>(
          "SELECT status FROM job_queue WHERE id = $1",
          [queued.rows[0]!.id],
        );
        return row.rows[0]?.status;
      }, (status) => status === "failed", "malformed Q&A index data to fail without retry");

      const job = await workerDb.query<{ status: string; attempts: number; error: string | null }>(
        "SELECT status, attempts, error FROM job_queue WHERE id = $1",
        [queued.rows[0]!.id],
      );
      expect(job.rows[0]).toMatchObject({ status: "failed", attempts: 1 });
      expect(job.rows[0]?.error).toContain("malformed embedding data");
      expect(job.rows[0]?.error).toContain("rebuild the index");

      const index = await workerDb.query<{ status: string; error: string | null }>(
        "SELECT status, error FROM embedding_indexes WHERE repo_id = $1 AND branch = 'main'",
        [repo.id],
      );
      expect(index.rows[0]?.status).toBe("stale");
      expect(index.rows[0]?.error).toContain("rebuild the index");
    } finally {
      await stopWorker(worker);
    }
  }, 45_000);

  it("keeps a newer provider index when an outdated worker finishes behind it", async () => {
    const storageRoot = path.join(tempRoot, "worker-storage");
    const repoName = "index-race";
    const repoId = await createIndexRaceRepository(storageRoot, repoName);
    const { port, close, releaseOldRequest, requests } = await startEmbeddingFixture();
    const newEndpoint = `http://127.0.0.1:${port}/new`;
    const oldEndpoint = `http://127.0.0.1:${port}/old`;
    const newProviderKey = testEmbeddingProviderKey(newEndpoint, "model-new", "2");
    const oldProviderKey = testEmbeddingProviderKey(oldEndpoint, "model-old", "2");
    let newWorker: ManagedWorker | null = null;
    let oldWorker: ManagedWorker | null = null;

    try {
      const outdatedJob = await workerDb.query<{ id: number }>(`
        INSERT INTO job_queue (queue, payload, max_attempts)
        VALUES ('semantic_index', $1, 2) RETURNING id
      `, [{ repoId: repoId.id, branch: "main", commitSha: repoId.commitSha }]);
      const outdatedJobId = outdatedJob.rows[0]!.id;
      await workerDb.query(`
        INSERT INTO embedding_indexes (repo_id, branch, commit_sha, provider_key, model, dimension, status, job_id)
        VALUES ($1, 'main', $2, $3, 'model-old', NULL, 'queued', $4)
      `, [repoId.id, repoId.commitSha, oldProviderKey, outdatedJobId]);

      oldWorker = startWorker(30_000, {
        FORGE_EMBEDDINGS_URL: oldEndpoint,
        FORGE_EMBEDDINGS_MODEL: "model-old",
        FORGE_EMBEDDINGS_DIM: "2",
      });
      await waitForOutput(oldWorker, "[worker:");
      await waitFor(
        async () => ({ requests: requests.old, output: oldWorker?.output.join("") }),
        (state) => state.requests > 0,
        "old embedding provider request",
      );
      oldWorker.child.kill("SIGTERM");
      await waitForOutput(oldWorker, "draining 1 in-flight job");

      // The new job takes ownership while the older provider call is open.
      await workerDb.query("BEGIN");
      const currentJob = await workerDb.query<{ id: number }>(`
        INSERT INTO job_queue (queue, payload, max_attempts)
        VALUES ('semantic_index', $1, 2) RETURNING id
      `, [{ repoId: repoId.id, branch: "main", commitSha: repoId.commitSha }]);
      const currentJobId = currentJob.rows[0]!.id;
      await workerDb.query(`
        UPDATE embedding_indexes
        SET provider_key = $1, model = 'model-new', dimension = NULL, status = 'queued',
            error = NULL, job_id = $2, updated_at = now()
        WHERE repo_id = $3 AND branch = 'main'
      `, [newProviderKey, currentJobId, repoId.id]);
      await workerDb.query("COMMIT");

      newWorker = startWorker(30_000, {
        FORGE_EMBEDDINGS_URL: newEndpoint,
        FORGE_EMBEDDINGS_MODEL: "model-new",
        FORGE_EMBEDDINGS_DIM: "2",
      });
      await waitForOutput(newWorker, "[worker:");
      await waitFor(
        async () => ({ requests: requests.new, output: newWorker?.output.join("") }),
        (state) => state.requests > 0,
        "new embedding provider request",
      );
      await waitFor(async () => {
        const state = await workerDb.query<{ status: string }>("SELECT status FROM job_queue WHERE id = $1", [currentJobId]);
        return state.rows[0]?.status;
      }, (status) => status === "done", "new provider index job to finish", 30_000);

      releaseOldRequest();
      await waitFor(async () => {
        const result = await workerDb.query<{ statuses: string[] }>(`
          SELECT array_agg(status ORDER BY id) AS statuses FROM job_queue WHERE id = ANY($1::int[])
        `, [[currentJobId, outdatedJobId]]);
        return result.rows[0]?.statuses;
      }, (statuses) => statuses?.length === 2 && statuses.every((status) => status === "done"), "both index jobs to finish", 30_000);

      const profile = await workerDb.query<{
        status: string;
        provider_key: string;
        model: string;
        dimension: number;
        job_id: number;
      }>(`SELECT status, provider_key, model, dimension, job_id FROM embedding_indexes WHERE repo_id = $1 AND branch = 'main'`, [repoId.id]);
      expect(profile.rows[0]).toEqual({
        status: "ready",
        provider_key: newProviderKey,
        model: "model-new",
        dimension: 2,
        job_id: currentJobId,
      });
      const vectors = await workerDb.query<{ embedding: string }>(`SELECT embedding::text AS embedding FROM embeddings WHERE repo_id = $1 AND branch = 'main'`, [repoId.id]);
      expect(vectors.rows).toEqual([{ embedding: "{0,1}" }]);
      const staged = await workerDb.query<{ count: number }>(`
        SELECT count(*)::int AS count FROM embedding_index_staging
        WHERE repo_id = $1 AND branch = 'main'
      `, [repoId.id]);
      expect(staged.rows[0]?.count).toBe(0);
      expect(requests.old).toBe(1);
      expect(requests.new).toBe(1);
      const outdatedRun = await workerDb.query<{ result: Record<string, unknown> }>(`SELECT result FROM job_runs WHERE job_queue_id = $1 ORDER BY id DESC LIMIT 1`, [outdatedJobId]);
      expect(outdatedRun.rows[0]?.result).toMatchObject({ chunks: 0, superseded: true });
    } finally {
      releaseOldRequest();
      if (oldWorker) await stopWorker(oldWorker);
      if (newWorker) await stopWorker(newWorker);
      await close();
    }
  }, 60_000);

  it("fails semantic-index file, chunk, and runtime budgets without replacing the public index", async () => {
    const scenarios: Array<{
      name: string;
      additionalFiles: Record<string, string>;
      environment: Record<string, string>;
      expectedError: string;
    }> = [
      {
        name: "files",
        additionalFiles: { "000-binary.bin": "counted even though it is not indexable" },
        environment: { FORGE_SEMANTIC_INDEX_MAX_FILES: "1" },
        expectedError: "file budget exceeded",
      },
      {
        name: "chunks",
        additionalFiles: { "README.md": "# First\nOne chunk\n# Second\nAnother chunk\n" },
        environment: { FORGE_SEMANTIC_INDEX_MAX_CHUNKS: "1" },
        expectedError: "chunk budget exceeded",
      },
      {
        name: "runtime",
        additionalFiles: {},
        environment: { FORGE_SEMANTIC_INDEX_MAX_RUNTIME_MS: "1" },
        expectedError: "runtime budget exceeded",
      },
    ];

    for (const scenario of scenarios) {
      const storageRoot = path.join(tempRoot, "worker-storage-budget-" + scenario.name);
      const repoName = "index-budget-" + scenario.name;
      const repo = await createIndexRaceRepository(storageRoot, repoName, scenario.additionalFiles);
      await workerDb.query(`
        INSERT INTO embedding_indexes (repo_id, branch, commit_sha, provider_key, model, dimension, status)
        VALUES ($1, 'main', $2, 'previous-index-provider', 'previous-model', 2, 'ready')
      `, [repo.id, repo.commitSha]);
      await workerDb.query(`
        INSERT INTO embeddings (repo_id, branch, path, line_start, line_end, symbol, kind, content, embedding)
        VALUES ($1, 'main', 'previous.ts', 1, 1, 'previous', 'symbol', 'previous branch index', ARRAY[0, 1]::real[])
      `, [repo.id]);
      const queued = await workerDb.query<{ id: number }>(`
        INSERT INTO job_queue (queue, payload, max_attempts)
        VALUES ('semantic_index', $1, 3) RETURNING id
      `, [{ repoId: repo.id, branch: "main", commitSha: repo.commitSha }]);
      const jobId = queued.rows[0]!.id;
      const worker = startWorker(30_000, {
        FORGE_STORAGE_ROOT: storageRoot,
        FORGE_EMBEDDINGS_URL: "",
        ...scenario.environment,
      });
      try {
        await waitForOutput(worker, "[worker:");
        const failed = await waitFor(async () => {
          const result = await workerDb.query<{ status: string; error: string | null; attempts: number }>(
            "SELECT status, error, attempts FROM job_queue WHERE id = $1",
            [jobId],
          );
          return result.rows[0] ?? null;
        }, (job) => job?.status === "failed", scenario.name + " semantic-index budget to fail", 30_000);
        expect(failed?.error).toContain(scenario.expectedError);
        expect(failed?.attempts).toBe(1);

        const profile = await workerDb.query<{ status: string; error: string | null }>(
          "SELECT status, error FROM embedding_indexes WHERE repo_id = $1 AND branch = 'main'",
          [repo.id],
        );
        expect(profile.rows[0]?.status).toBe("failed");
        expect(profile.rows[0]?.error).toContain(scenario.expectedError);
        const publicIndex = await workerDb.query<{ path: string; content: string }>(
          "SELECT path, content FROM embeddings WHERE repo_id = $1 AND branch = 'main'",
          [repo.id],
        );
        expect(publicIndex.rows).toEqual([{ path: "previous.ts", content: "previous branch index" }]);
        const staged = await workerDb.query<{ count: number }>(
          "SELECT count(*)::int AS count FROM embedding_index_staging WHERE repo_id = $1 AND branch = 'main'",
          [repo.id],
        );
        expect(staged.rows[0]?.count).toBe(0);
        const run = await workerDb.query<{ status: string }>(
          "SELECT status FROM job_runs WHERE job_queue_id = $1 ORDER BY id DESC LIMIT 1",
          [jobId],
        );
        expect(run.rows[0]?.status).toBe("failed");
      } finally {
        await stopWorker(worker);
      }
    }
  }, 120_000);

  it.each([
    ["FORGE_JOB_CONCURRENCY", "0"],
    ["FORGE_JOB_CONCURRENCY", "101"],
    ["FORGE_JOB_CONCURRENCY", "1.5"],
    ["FORGE_SEMANTIC_INDEX_CONCURRENCY", "0"],
    ["FORGE_SEMANTIC_INDEX_CONCURRENCY", "101"],
    ["FORGE_AI_PROVIDER_CONCURRENCY", "0"],
    ["FORGE_AI_PROVIDER_CONCURRENCY", "101"],
    ["FORGE_AI_PROVIDER_CONCURRENCY", "1.5"],
    ["FORGE_SEMANTIC_INDEX_MAX_FILES", "1e3"],
    ["FORGE_SEMANTIC_INDEX_MAX_CHUNKS", "1e3"],
    ["FORGE_SEMANTIC_INDEX_MAX_RUNTIME_MS", "1e3"],
  ] as const)("rejects %s=%s before claiming queued work", async (setting, value) => {
    const queued = await workerDb.query<{ id: number }>(`
      INSERT INTO job_queue (queue, payload, max_attempts)
      VALUES ('qa_answer', $1, 1) RETURNING id
    `, [{ repoId: 999999, branch: "main", question: "startup validation probe", askerId: null }]);
    const jobId = queued.rows[0]!.id;
    const worker = startWorker(3_000, { [setting]: value });
    const maximum = setting.endsWith("CONCURRENCY") ? 100 : Number.MAX_SAFE_INTEGER;

    try {
      await waitForOutput(worker, `${setting} must be a positive integer no greater than ${maximum}`);
      const processExit = await worker.exit;
      expect(processExit.code).not.toBe(0);
      expect(worker.output.join("")).not.toContain("[worker:");

      const job = await workerDb.query<{ status: string; attempts: number; locked_by: string | null }>(
        "SELECT status, attempts, locked_by FROM job_queue WHERE id = $1",
        [jobId],
      );
      expect(job.rows[0]).toMatchObject({ status: "queued", attempts: 0, locked_by: null });
    } finally {
      await stopWorker(worker);
    }
  });

  it("enforces the semantic-index cap across independent worker processes", async () => {
    const storageRoot = path.join(tempRoot, "worker-storage-index-fairness");
    const firstRepo = await createIndexRaceRepository(storageRoot, "index-fairness-first");
    const secondRepo = await createIndexRaceRepository(storageRoot, "index-fairness-second");
    const indexes: Array<{ id: number }> = [];
    const firstQueued = await workerDb.query<{ id: number }>(`
      INSERT INTO job_queue (queue, payload, max_attempts)
      VALUES ('semantic_index', $1, 1) RETURNING id
    `, [{ repoId: firstRepo.id, branch: "main", commitSha: firstRepo.commitSha }]);
    indexes.push(firstQueued.rows[0]!);

    const fixture = await startBlockingEmbeddingFixture();
    const endpoint = `http://127.0.0.1:${fixture.port}/embeddings`;
    const workerEnv = {
      FORGE_STORAGE_ROOT: storageRoot,
      FORGE_EMBEDDINGS_URL: endpoint,
      FORGE_EMBEDDINGS_MODEL: "fairness-model",
      FORGE_EMBEDDINGS_DIM: "2",
      FORGE_AI_TIMEOUT_MS: "120000",
      FORGE_SEMANTIC_INDEX_CONCURRENCY: "2",
    };
    const workerProcesses: Array<ReturnType<typeof startWorker>> = [];
    const firstWorker = startWorker(30_000, { ...workerEnv, FORGE_JOB_CONCURRENCY: "1" });
    workerProcesses.push(firstWorker);
    let qaId: number | null = null;

    try {
      await waitForOutput(firstWorker, "[worker:");
      await waitFor(async () => fixture.requestCount(), (count) => count >= 1, "the first process to claim one semantic index", 30_000)
        .catch((error: unknown) => {
          throw new Error(`${error instanceof Error ? error.message : String(error)}\nworker output:\n${firstWorker.output.join("")}`);
        });

      // Queue more indexing work only after the first process has one blocked
      // index. Its per-process cap is one, so the second process must compete
      // for the global slot rather than relying on same-process parallelism.
      for (const repo of [secondRepo, firstRepo]) {
        const queued = await workerDb.query<{ id: number }>(`
          INSERT INTO job_queue (queue, payload, max_attempts)
          VALUES ('semantic_index', $1, 1) RETURNING id
        `, [{ repoId: repo.id, branch: "main", commitSha: repo.commitSha }]);
        indexes.push(queued.rows[0]!);
      }
      const qa = await workerDb.query<{ id: number }>(`
        INSERT INTO job_queue (queue, payload, max_attempts)
        VALUES ('qa_answer', $1, 1) RETURNING id
      `, [{ repoId: firstRepo.id, branch: "main", question: "recovery probe", askerId: null }]);
      qaId = qa.rows[0]!.id;

      const secondWorker = startWorker(30_000, { ...workerEnv, FORGE_JOB_CONCURRENCY: "2" });
      workerProcesses.push(secondWorker);
      await waitForOutput(secondWorker, "[worker:");
      await waitFor(async () => fixture.requestCount(), (count) => count >= 2, "a second process to claim the second semantic index", 30_000);
      const qaStatus = await waitFor(async () => {
        const result = await workerDb.query<{ status: string }>("SELECT status FROM job_queue WHERE id = $1", [qaId]);
        return result.rows[0]?.status;
      }, (status) => status === "failed", "queued Q&A work to run while indexing is capped", 30_000);
      expect(qaStatus).toBe("failed");

      const indexIds = indexes.map((row) => row.id);
      const states = await workerDb.query<{ id: number; status: string; locked_by: string | null }>(
        "SELECT id, status, locked_by FROM job_queue WHERE id = ANY($1::int[]) ORDER BY id",
        [indexIds],
      );
      expect(states.rows.map(({ status }) => status)).toEqual(["active", "active", "queued"]);
      expect(states.rows[0]?.locked_by).not.toBeNull();
      expect(states.rows[1]?.locked_by).not.toBeNull();
      expect(states.rows[0]?.locked_by).not.toBe(states.rows[1]?.locked_by);
      expect(states.rows[2]?.locked_by).toBeNull();
      expect(fixture.requestCount()).toBe(2);
    } finally {
      fixture.release();
      try {
        const indexIds = indexes.map((row) => row.id);
        await waitFor(async () => {
          const result = await workerDb.query<{ id: number; status: string }>(
            "SELECT id, status FROM job_queue WHERE id = ANY($1::int[]) ORDER BY id",
            [indexIds],
          );
          return result.rows;
        }, (rows) => rows.length === indexIds.length && rows.every((row) => row.status === "done"), "queued semantic indexes to finish after provider release", 30_000)
          .catch((error: unknown) => {
            throw new Error(`${error instanceof Error ? error.message : String(error)}\nworker output:\n${workerProcesses.map((worker) => worker.output.join("")).join("\n--- worker ---\n")}`);
          });
      } finally {
        await Promise.all(workerProcesses.map((worker) => stopWorker(worker)));
        await fixture.close();
      }
    }
  }, 120_000);

  it("stages semantic-index batches before atomically promoting the full branch index", async () => {
    const storageRoot = path.join(tempRoot, "worker-storage-batches");
    const repoName = "index-batches";
    const markdown = Array.from({ length: 205 }, (_, index) => `# Section ${index}\nIndexed section ${index}`).join("\n");
    const repoId = await createIndexRaceRepository(storageRoot, repoName, { "README.md": markdown });
    const { port, requestCount, releaseThirdRequest, close } = await startStagingEmbeddingFixture();
    const endpoint = `http://127.0.0.1:${port}/embeddings`;
    const providerKey = testEmbeddingProviderKey(endpoint, "batch-model", "2");
    const queued = await workerDb.query<{ id: number }>(`
      INSERT INTO job_queue (queue, payload, max_attempts)
      VALUES ('semantic_index', $1, 2) RETURNING id
    `, [{ repoId: repoId.id, branch: "main", commitSha: repoId.commitSha }]);
    const jobId = queued.rows[0]!.id;
    await workerDb.query(`
      INSERT INTO embedding_indexes (repo_id, branch, commit_sha, provider_key, model, dimension, status, job_id)
      VALUES ($1, 'main', $2, $3, 'batch-model', NULL, 'queued', $4)
    `, [repoId.id, repoId.commitSha, providerKey, jobId]);
    await workerDb.query(`
      INSERT INTO embeddings (repo_id, branch, path, line_start, line_end, symbol, kind, content, embedding)
      VALUES ($1, 'main', 'previous.ts', 1, 1, 'previous', 'symbol', 'previous branch index', ARRAY[0, 1]::real[])
    `, [repoId.id]);

    const worker = startWorker(30_000, {
      FORGE_STORAGE_ROOT: storageRoot,
      FORGE_EMBEDDINGS_URL: endpoint,
      FORGE_EMBEDDINGS_MODEL: "batch-model",
      FORGE_EMBEDDINGS_DIM: "2",
      FORGE_AI_TIMEOUT_MS: "120000",
    });
    try {
      await waitForOutput(worker, "[worker:");
      await waitFor(async () => requestCount(), (count) => count >= 3, "third embedding batch to pause", 30_000)
        .catch((error: unknown) => {
          throw new Error(`${error instanceof Error ? error.message : String(error)}\nworker output:\n${worker.output.join("")}`);
        });

      const staged = await workerDb.query<{ count: number }>(`
        SELECT count(*)::int AS count FROM embedding_index_staging
        WHERE repo_id = $1 AND branch = 'main' AND job_id = $2
      `, [repoId.id, jobId]);
      const publicIndex = await workerDb.query<{ path: string; content: string }>(`
        SELECT path, content FROM embeddings WHERE repo_id = $1 AND branch = 'main'
      `, [repoId.id]);
      expect(staged.rows[0]?.count).toBe(64);
      expect(publicIndex.rows).toEqual([{ path: "previous.ts", content: "previous branch index" }]);

      const progress = await workerDb.query<{ message: string }>(`
        SELECT job_event.message
        FROM job_events AS job_event
        JOIN job_runs AS job_run ON job_run.id = job_event.job_run_id
        WHERE job_run.job_queue_id = $1 AND job_event.message LIKE 'Semantic index progress:%'
        ORDER BY job_event.id
      `, [jobId]);
      expect(progress.rows).toHaveLength(1);
      expect(progress.rows[0]?.message).toMatch(/^Semantic index progress: 64 chunks staged; \d+ files scanned$/);
      expect(progress.rows[0]?.message).not.toContain("README.md");
      expect(progress.rows[0]?.message).not.toContain("Indexed section");
      expect(progress.rows[0]?.message).not.toContain("embedding");

      releaseThirdRequest();
      await waitFor(async () => {
        const result = await workerDb.query<{ status: string }>("SELECT status FROM job_queue WHERE id = $1", [jobId]);
        return result.rows[0]?.status;
      }, (status) => status === "done", "batched semantic index to finish", 30_000);

      const promoted = await workerDb.query<{ count: number }>(`
        SELECT count(*)::int AS count FROM embeddings WHERE repo_id = $1 AND branch = 'main'
      `, [repoId.id]);
      const previousVectors = await workerDb.query<{ count: number }>(`
        SELECT count(*)::int AS count FROM embeddings
        WHERE repo_id = $1 AND branch = 'main' AND content = 'previous branch index'
      `, [repoId.id]);
      const remainingStaging = await workerDb.query<{ count: number }>(`
        SELECT count(*)::int AS count FROM embedding_index_staging WHERE repo_id = $1 AND branch = 'main'
      `, [repoId.id]);
      expect(promoted.rows[0]?.count).toBeGreaterThan(200);
      expect(previousVectors.rows[0]?.count).toBe(0);
      expect(remainingStaging.rows[0]?.count).toBe(0);
    } finally {
      releaseThirdRequest();
      await stopWorker(worker);
      await close();
    }
  }, 60_000);

  it("preserves the public semantic index when a provider fails after a staged batch", async () => {
    const storageRoot = path.join(tempRoot, "worker-storage-batch-failure");
    const repoName = "index-batch-failure";
    const markdown = Array.from({ length: 205 }, (_, index) => `# Section ${index}\nIndexed section ${index}`).join("\n");
    const repoId = await createIndexRaceRepository(storageRoot, repoName, { "README.md": markdown });
    const { port, requestCount, releaseThirdRequest, close } = await startStagingEmbeddingFixture({ failOnRequest: 3 });
    const endpoint = `http://127.0.0.1:${port}/embeddings`;
    const providerKey = testEmbeddingProviderKey(endpoint, "batch-model", "2");
    const queued = await workerDb.query<{ id: number }>(`
      INSERT INTO job_queue (queue, payload, max_attempts)
      VALUES ('semantic_index', $1, 1) RETURNING id
    `, [{ repoId: repoId.id, branch: "main", commitSha: repoId.commitSha }]);
    const jobId = queued.rows[0]!.id;
    await workerDb.query(`
      INSERT INTO embedding_indexes (repo_id, branch, commit_sha, provider_key, model, dimension, status, job_id)
      VALUES ($1, 'main', $2, $3, 'batch-model', NULL, 'queued', $4)
    `, [repoId.id, repoId.commitSha, providerKey, jobId]);
    await workerDb.query(`
      INSERT INTO embeddings (repo_id, branch, path, line_start, line_end, symbol, kind, content, embedding)
      VALUES ($1, 'main', 'previous.ts', 1, 1, 'previous', 'symbol', 'previous branch index', ARRAY[0, 1]::real[])
    `, [repoId.id]);

    const worker = startWorker(30_000, {
      FORGE_STORAGE_ROOT: storageRoot,
      FORGE_EMBEDDINGS_URL: endpoint,
      FORGE_EMBEDDINGS_MODEL: "batch-model",
      FORGE_EMBEDDINGS_DIM: "2",
      FORGE_AI_TIMEOUT_MS: "120000",
    });
    try {
      await waitForOutput(worker, "[worker:");
      await waitFor(async () => requestCount(), (count) => count >= 3, "third embedding batch to pause", 30_000)
        .catch((error: unknown) => {
          throw new Error(`${error instanceof Error ? error.message : String(error)}\nworker output:\n${worker.output.join("")}`);
        });
      const staged = await workerDb.query<{ count: number }>(`
        SELECT count(*)::int AS count FROM embedding_index_staging
        WHERE repo_id = $1 AND branch = 'main' AND job_id = $2
      `, [repoId.id, jobId]);
      const publicIndex = await workerDb.query<{ path: string; content: string }>(`
        SELECT path, content FROM embeddings WHERE repo_id = $1 AND branch = 'main'
      `, [repoId.id]);
      expect(staged.rows[0]?.count).toBe(64);
      expect(publicIndex.rows).toEqual([{ path: "previous.ts", content: "previous branch index" }]);

      releaseThirdRequest();
      await waitFor(async () => {
        const result = await workerDb.query<{ status: string }>("SELECT status FROM job_queue WHERE id = $1", [jobId]);
        return result.rows[0]?.status;
      }, (status) => status === "failed", "provider-failed semantic index job", 30_000);

      const remainingPublicIndex = await workerDb.query<{ path: string; content: string }>(`
        SELECT path, content FROM embeddings WHERE repo_id = $1 AND branch = 'main'
      `, [repoId.id]);
      const indexStatus = await workerDb.query<{ status: string }>(`
        SELECT status FROM embedding_indexes WHERE repo_id = $1 AND branch = 'main'
      `, [repoId.id]);
      const remainingStaging = await workerDb.query<{ count: number }>(`
        SELECT count(*)::int AS count FROM embedding_index_staging
        WHERE repo_id = $1 AND branch = 'main'
      `, [repoId.id]);
      expect(remainingPublicIndex.rows).toEqual([{ path: "previous.ts", content: "previous branch index" }]);
      expect(indexStatus.rows[0]?.status).toBe("failed");
      expect(remainingStaging.rows[0]?.count).toBe(0);
      expect(requestCount()).toBe(3);
    } finally {
      releaseThirdRequest();
      await stopWorker(worker);
      await close();
    }
  }, 60_000);

  it("cancels an in-flight semantic-index batch on shutdown and retries after staging cleanup", async () => {
    const storageRoot = path.join(tempRoot, "worker-storage-index-cancel");
    const repoName = "index-cancel";
    const markdown = Array.from({ length: 205 }, (_, index) => `# Section ${index}\nIndexed section ${index}`).join("\n");
    const repoId = await createIndexRaceRepository(storageRoot, repoName, { "README.md": markdown });
    const { port, requestCount, releaseThirdRequest, close } = await startStagingEmbeddingFixture();
    const endpoint = `http://127.0.0.1:${port}/embeddings`;
    const providerKey = testEmbeddingProviderKey(endpoint, "batch-model", "2");
    const queued = await workerDb.query<{ id: number }>(`
      INSERT INTO job_queue (queue, payload, max_attempts)
      VALUES ('semantic_index', $1, 3) RETURNING id
    `, [{ repoId: repoId.id, branch: "main", commitSha: repoId.commitSha }]);
    const jobId = queued.rows[0]!.id;
    await workerDb.query(`
      INSERT INTO embedding_indexes (repo_id, branch, commit_sha, provider_key, model, dimension, status, job_id)
      VALUES ($1, 'main', $2, $3, 'batch-model', NULL, 'queued', $4)
    `, [repoId.id, repoId.commitSha, providerKey, jobId]);
    await workerDb.query(`
      INSERT INTO embeddings (repo_id, branch, path, line_start, line_end, symbol, kind, content, embedding)
      VALUES ($1, 'main', 'previous.ts', 1, 1, 'previous', 'symbol', 'previous branch index', ARRAY[0, 1]::real[])
    `, [repoId.id]);

    let worker: ManagedWorker | undefined;
    let retryWorker: ManagedWorker | undefined;
    try {
      worker = startWorker(30_000, {
        FORGE_STORAGE_ROOT: storageRoot,
        FORGE_EMBEDDINGS_URL: endpoint,
        FORGE_EMBEDDINGS_MODEL: "batch-model",
        FORGE_EMBEDDINGS_DIM: "2",
        FORGE_AI_PROVIDER_CONCURRENCY: "1",
        FORGE_AI_TIMEOUT_MS: "120000",
      });
      await waitForOutput(worker, "[worker:");
      await waitFor(async () => requestCount(), (count) => count >= 3, "third embedding batch to pause", 30_000);
      const beforeCancel = await workerDb.query<{ count: number }>(`
        SELECT count(*)::int AS count FROM embedding_index_staging
        WHERE repo_id = $1 AND branch = 'main' AND job_id = $2
      `, [repoId.id, jobId]);
      expect(beforeCancel.rows[0]?.count).toBe(64);

      await stopWorker(worker);
      worker = undefined;
      const cancelled = await workerDb.query<{ status: string; attempts: number }>(
        "SELECT status, attempts FROM job_queue WHERE id = $1",
        [jobId],
      );
      const failedIndex = await workerDb.query<{ status: string }>(
        "SELECT status FROM embedding_indexes WHERE repo_id = $1 AND branch = 'main'",
        [repoId.id],
      );
      const cleanedStaging = await workerDb.query<{ count: number }>(`
        SELECT count(*)::int AS count FROM embedding_index_staging
        WHERE repo_id = $1 AND branch = 'main' AND job_id = $2
      `, [repoId.id, jobId]);
      const retainedPublicIndex = await workerDb.query<{ content: string }>(`
        SELECT content FROM embeddings WHERE repo_id = $1 AND branch = 'main'
      `, [repoId.id]);
      expect(cancelled.rows[0]).toMatchObject({ status: "queued", attempts: 1 });
      expect(failedIndex.rows[0]?.status).toBe("failed");
      expect(cleanedStaging.rows[0]?.count).toBe(0);
      expect(retainedPublicIndex.rows).toEqual([{ content: "previous branch index" }]);

      releaseThirdRequest();
      retryWorker = startWorker(30_000, {
        FORGE_STORAGE_ROOT: storageRoot,
        FORGE_EMBEDDINGS_URL: endpoint,
        FORGE_EMBEDDINGS_MODEL: "batch-model",
        FORGE_EMBEDDINGS_DIM: "2",
        FORGE_AI_PROVIDER_CONCURRENCY: "1",
      });
      await waitFor(async () => {
        const result = await workerDb.query<{ status: string }>("SELECT status FROM job_queue WHERE id = $1", [jobId]);
        return result.rows[0]?.status;
      }, (status) => status === "done", "cancelled semantic index to retry and finish", 60_000);
      const completedIndex = await workerDb.query<{ status: string }>(
        "SELECT status FROM embedding_indexes WHERE repo_id = $1 AND branch = 'main'",
        [repoId.id],
      );
      const finalStaging = await workerDb.query<{ count: number }>(`
        SELECT count(*)::int AS count FROM embedding_index_staging WHERE repo_id = $1 AND branch = 'main'
      `, [repoId.id]);
      const promotedVectors = await workerDb.query<{ count: number }>(`
        SELECT count(*)::int AS count FROM embeddings WHERE repo_id = $1 AND branch = 'main'
      `, [repoId.id]);
      expect(completedIndex.rows[0]?.status).toBe("ready");
      expect(finalStaging.rows[0]?.count).toBe(0);
      expect(promotedVectors.rows[0]?.count).toBeGreaterThan(200);
    } finally {
      releaseThirdRequest();
      if (worker) await stopWorker(worker);
      if (retryWorker) await stopWorker(retryWorker);
      await close();
    }
  }, 90_000);

  it("keeps the prior index and only reaps its own staging after the branch tip moves", async () => {
    const storageRoot = path.join(tempRoot, "worker-storage-branch-tip-race");
    const repoName = "index-branch-tip-race";
    const markdown = Array.from({ length: 205 }, (_, index) => `# Section ${index}\nIndexed section ${index}`).join("\n");
    const repoId = await createIndexRaceRepository(storageRoot, repoName, { "README.md": markdown });
    const { port, requestCount, releaseThirdRequest, close } = await startStagingEmbeddingFixture();
    const endpoint = `http://127.0.0.1:${port}/embeddings`;
    const providerKey = testEmbeddingProviderKey(endpoint, "batch-model", "2");
    const queued = await workerDb.query<{ id: number }>(`
      INSERT INTO job_queue (queue, payload, max_attempts)
      VALUES ('semantic_index', $1, 2) RETURNING id
    `, [{ repoId: repoId.id, branch: "main", commitSha: repoId.commitSha }]);
    const jobId = queued.rows[0]!.id;
    await workerDb.query(`
      INSERT INTO embedding_indexes (repo_id, branch, commit_sha, provider_key, model, dimension, status, job_id)
      VALUES ($1, 'main', $2, $3, 'batch-model', NULL, 'queued', $4)
    `, [repoId.id, repoId.commitSha, providerKey, jobId]);
    await workerDb.query(`
      INSERT INTO embeddings (repo_id, branch, path, line_start, line_end, symbol, kind, content, embedding)
      VALUES ($1, 'main', 'previous.ts', 1, 1, 'previous', 'symbol', 'previous branch index', ARRAY[0, 1]::real[])
    `, [repoId.id]);

    const worker = startWorker(30_000, {
      FORGE_STORAGE_ROOT: storageRoot,
      FORGE_EMBEDDINGS_URL: endpoint,
      FORGE_EMBEDDINGS_MODEL: "batch-model",
      FORGE_EMBEDDINGS_DIM: "2",
    });
    try {
      await waitForOutput(worker, "[worker:");
      await waitFor(async () => requestCount(), (count) => count >= 3, "third embedding batch to pause", 30_000);
      const staged = await workerDb.query<{ count: number }>(`
        SELECT count(*)::int AS count FROM embedding_index_staging
        WHERE repo_id = $1 AND branch = 'main' AND job_id = $2
      `, [repoId.id, jobId]);
      expect(staged.rows[0]?.count).toBe(64);

      const worktree = path.join(tempRoot, `${repoName}-worktree`);
      const bareRepo = path.join(storageRoot, "repos", indexRaceOrgSlug(repoName), `${repoName}.git`);
      await writeFile(path.join(worktree, "tip.txt"), "new branch tip\n");
      await exec("git", ["-C", worktree, "add", "tip.txt"]);
      await exec("git", ["-C", worktree, "commit", "--quiet", "-m", "move branch tip during index build"]);
      const newCommitSha = (await exec("git", ["-C", worktree, "rev-parse", "HEAD"])).stdout.trim();
      await exec("git", ["-C", worktree, "push", "--quiet", "origin", "HEAD:refs/heads/main"]);

      const successor = await workerDb.query<{ id: number }>(`
        INSERT INTO job_queue (queue, payload, max_attempts, run_at)
        VALUES ('semantic_index', $1, 2, now() + interval '1 hour') RETURNING id
      `, [{ repoId: repoId.id, branch: "main", commitSha: newCommitSha }]);
      const successorJobId = successor.rows[0]!.id;
      await workerDb.query(`
        INSERT INTO embedding_index_staging (job_id, repo_id, branch, path, line_start, line_end, kind, content, embedding)
        VALUES ($1, $2, 'main', 'successor.ts', 1, 1, 'text', 'successor staged vector', ARRAY[1::real])
      `, [successorJobId, repoId.id]);

      releaseThirdRequest();
      await waitFor(async () => {
        const result = await workerDb.query<{ status: string }>("SELECT status FROM job_queue WHERE id = $1", [jobId]);
        return result.rows[0]?.status;
      }, (status) => status === "done", "superseded index job to finish", 30_000);

      const movedTip = (await exec("git", ["--git-dir", bareRepo, "rev-parse", "refs/heads/main"])).stdout.trim();
      const index = await workerDb.query<{ status: string; commitSha: string }>(`
        SELECT status, commit_sha AS "commitSha" FROM embedding_indexes WHERE repo_id = $1 AND branch = 'main'
      `, [repoId.id]);
      const publicIndex = await workerDb.query<{ path: string; content: string }>(`
        SELECT path, content FROM embeddings WHERE repo_id = $1 AND branch = 'main'
      `, [repoId.id]);
      const remainingStaging = await workerDb.query<{ jobId: number; content: string }>(`
        SELECT job_id AS "jobId", content FROM embedding_index_staging
        WHERE repo_id = $1 AND branch = 'main' ORDER BY job_id
      `, [repoId.id]);
      expect(movedTip).toBe(newCommitSha);
      expect(index.rows).toEqual([{ status: "stale", commitSha: repoId.commitSha }]);
      expect(publicIndex.rows).toEqual([{ path: "previous.ts", content: "previous branch index" }]);
      expect(remainingStaging.rows).toEqual([{ jobId: successorJobId, content: "successor staged vector" }]);
    } finally {
      releaseThirdRequest();
      await stopWorker(worker);
      await close();
    }
  }, 60_000);

  it.skipIf(!canRunBackupRestore())("backs up and restores matching database and Git repository data", async () => {
    const storageRoot = path.join(tempRoot, "storage-source");
    const repoPath = path.join(storageRoot, "repos", "recovery-org", "recovery-repo.git");
    const workPath = path.join(tempRoot, "backup-worktree");
    const outputDir = path.join(tempRoot, "backups");
    const restoreStorage = path.join(tempRoot, "storage-restored");
    const wrapperDir = path.join(tempRoot, "pg-bin");
    await mkdir(path.dirname(repoPath), { recursive: true });
    await mkdir(restoreStorage, { recursive: true });
    await mkdir(outputDir, { recursive: true });
    await writeFile(path.join(storageRoot, "ssh_host_ed25519_key"), "private host key sentinel\n");
    await writeFile(path.join(storageRoot, "ssh_host_ed25519_key.pub"), "public host key sentinel\n");
    await execFileSyncAsync("git", ["init", "--bare", repoPath]);
    await execFileSyncAsync("git", ["init", workPath]);
    await writeFile(path.join(workPath, "README.md"), "restore sentinel\n");
    await execFileSyncAsync("git", ["-C", workPath, "add", "README.md"]);
    await execFileSyncAsync("git", ["-C", workPath, "-c", "user.name=Recovery Test", "-c", "user.email=recovery@example.test", "commit", "-m", "seed recovery repo"]);
    const expectedCommit = (await exec("git", ["-C", workPath, "rev-parse", "HEAD"])).stdout.trim();
    await execFileSyncAsync("git", ["-C", workPath, "remote", "add", "origin", repoPath]);
    await execFileSyncAsync("git", ["-C", workPath, "push", "origin", "HEAD:main"]);

    const source = new pg.Client({ connectionString: backupDbUrl });
    await source.connect();
    await source.query("CREATE TABLE recovery_backup_marker (value text PRIMARY KEY)");
    await source.query("INSERT INTO recovery_backup_marker VALUES ($1)", [`snapshot-${suffix}`]);
    await source.end();

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      DATABASE_URL: backupDbUrl,
      FORGE_STORAGE_ROOT: storageRoot,
    };
    if (!hasCommand("pg_dump")) {
      await mkdir(wrapperDir, { recursive: true });
      const wrapper = path.join(wrapperDir, "pg_dump");
      await writeFile(wrapper, [
        "#!/bin/sh",
        "set -eu",
        "shift",
        "exec docker exec -i \"$FORGE_TEST_POSTGRES_CONTAINER\" pg_dump -U \"$FORGE_TEST_POSTGRES_USER\" -d \"$FORGE_BACKUP_TEST_DB\"",
      ].join("\n") + "\n");
      await chmod(wrapper, 0o755);
      env.PATH = `${wrapperDir}:${process.env.PATH ?? ""}`;
      env.FORGE_BACKUP_TEST_DB = backupDbName;
      env.FORGE_TEST_POSTGRES_USER = postgresUser();
    }
    await exec("bash", [path.resolve(process.cwd(), "../../scripts/backup.sh"), outputDir], { cwd: process.cwd(), env });

    const files = await readdir(outputDir);
    const dbArchive = files.find((file) => file.startsWith("db-") && file.endsWith(".sql.gz"));
    const repoArchive = files.find((file) => file.startsWith("repos-") && file.endsWith(".tar.gz"));
    const completeArchive = files.find((file) => file.startsWith("backup-") && file.endsWith(".complete"));
    expect(dbArchive).toBeTruthy();
    expect(repoArchive).toBeTruthy();
    expect(completeArchive).toBeTruthy();
    const marker = await readFile(path.join(outputDir, completeArchive!), "utf8");
    expect(marker).toContain(`database=${dbArchive}`);
    expect(marker).toContain(`repositories=${repoArchive}`);
    const sqlDump = spawnSync("gzip", ["-dc", path.join(outputDir, dbArchive!)], { maxBuffer: 20 * 1024 * 1024 });
    expect(sqlDump.status, sqlDump.stderr.toString()).toBe(0);
    await createRestoreTargetDatabase();
    const container = process.env.FORGE_TEST_POSTGRES_CONTAINER;
    if (container && !hasCommand("psql")) {
      const restored = spawnSync("docker", ["exec", "-i", container, "psql", "-U", postgresUser(),
        "--set", "ON_ERROR_STOP=on", "-d", restoreDbName], {
        input: sqlDump.stdout,
        maxBuffer: 20 * 1024 * 1024,
      });
      expect(restored.status, restored.stderr.toString()).toBe(0);
    } else {
      const restored = spawnSync("psql", ["--set", "ON_ERROR_STOP=on", testDbDsn(restoreDbName)], {
        input: sqlDump.stdout,
        maxBuffer: 20 * 1024 * 1024,
      });
      expect(restored.status, restored.stderr.toString()).toBe(0);
    }
    await execFileSyncAsync("tar", ["-xzf", path.join(outputDir, repoArchive!), "-C", restoreStorage]);

    const restoredDb = new pg.Client({ connectionString: testDbDsn(restoreDbName) });
    await restoredDb.connect();
    const restoredMarker = await restoredDb.query<{ value: string }>("SELECT value FROM recovery_backup_marker");
    expect(restoredMarker.rows[0]?.value).toBe(`snapshot-${suffix}`);
    await restoredDb.end();
    const restoredCommit = (await exec("git", ["--git-dir", path.join(restoreStorage, "repos", "recovery-org", "recovery-repo.git"), "rev-parse", "refs/heads/main"])).stdout.trim();
    expect(restoredCommit).toBe(expectedCommit);
    expect(await readFile(path.join(restoreStorage, "ssh_host_ed25519_key"), "utf8")).toBe("private host key sentinel\n");
    expect(await readFile(path.join(restoreStorage, "ssh_host_ed25519_key.pub"), "utf8")).toBe("public host key sentinel\n");
    await dropDatabase(restoreDbName);
  }, 60_000);
});

async function createDatabase(name: string): Promise<void> {
  const admin = new pg.Client({ connectionString: adminDsn() });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  await admin.query(`CREATE DATABASE "${name}"`);
  await admin.end();
}

async function createIndexRaceRepository(
  storageRoot: string,
  repoName: string,
  additionalFiles: Record<string, string> = {},
): Promise<{ id: number; commitSha: string }> {
  const identifier = `${suffix}-${repoName}`;
  const orgSlug = indexRaceOrgSlug(repoName);
  const repoRoot = path.join(storageRoot, "repos", orgSlug);
  const worktree = path.join(tempRoot, `${repoName}-worktree`);
  const bareRepo = path.join(repoRoot, `${repoName}.git`);
  await mkdir(repoRoot, { recursive: true });
  await mkdir(worktree, { recursive: true });
  await writeFile(path.join(worktree, "src-index.ts"), "export const raceFixture = 'index this content';\n");
  for (const [filePath, content] of Object.entries(additionalFiles)) {
    await mkdir(path.dirname(path.join(worktree, filePath)), { recursive: true });
    await writeFile(path.join(worktree, filePath), content);
  }
  await exec("git", ["init", "--quiet", worktree]);
  await exec("git", ["-C", worktree, "config", "user.name", "Forge recovery test"]);
  await exec("git", ["-C", worktree, "config", "user.email", "recovery@example.invalid"]);
  await exec("git", ["-C", worktree, "add", "--all"]);
  await exec("git", ["-C", worktree, "commit", "--quiet", "-m", "seed index race repository"]);
  await exec("git", ["init", "--bare", "--quiet", bareRepo]);
  await exec("git", ["-C", worktree, "remote", "add", "origin", bareRepo]);
  await exec("git", ["-C", worktree, "push", "--quiet", "origin", "HEAD:refs/heads/main"]);
  const { stdout } = await exec("git", ["-C", worktree, "rev-parse", "HEAD"]);

  const user = await workerDb.query<{ id: number }>(`
    INSERT INTO users (email, name, handle, password_hash)
    VALUES ($1, 'Index Race Test', $2, 'test-hash') RETURNING id
  `, [`${identifier}@example.invalid`, identifier]);
  const organization = await workerDb.query<{ id: number }>(`
    INSERT INTO organizations (slug, name, owner_id)
    VALUES ($1, 'Index Race Test', $2) RETURNING id
  `, [orgSlug, user.rows[0]!.id]);
  const repository = await workerDb.query<{ id: number }>(`
    INSERT INTO repositories (org_id, name, visibility, default_branch)
    VALUES ($1, $2, 'private', 'main') RETURNING id
  `, [organization.rows[0]!.id, repoName]);

  return { id: repository.rows[0]!.id, commitSha: stdout.trim() };
}

function indexRaceOrgSlug(repoName: string): string {
  const identifier = `${suffix}-${repoName}`;
  return `index-race-${createHash("sha256").update(identifier).digest("hex").slice(0, 12)}`;
}

async function startEmbeddingFixture(): Promise<{ port: number; close: () => Promise<void>; releaseOldRequest: () => void; requests: { new: number; old: number } }> {
  let releaseOldRequest!: () => void;
  const oldRequestGate = new Promise<void>((resolve) => { releaseOldRequest = resolve; });
  const requests = { new: 0, old: 0 };
  const server = createServer(async (request, response) => {
    const endpoint = request.url === "/new" ? "new" : "old";
    requests[endpoint]++;
    request.setEncoding("utf8");
    let body = "";
    for await (const chunk of request) body += chunk;
    const payload = JSON.parse(body) as { input: unknown[] };
    if (endpoint === "old") await oldRequestGate;
    const embedding = endpoint === "new" ? [0, 1] : [1, 0];
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ data: payload.input.map((_, index) => ({ index, embedding })) }));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = (server.address() as AddressInfo).port;
  const close = () => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return { port, close, releaseOldRequest, requests };
}

async function startBlockingEmbeddingFixture(): Promise<{
  port: number;
  requestCount: () => number;
  release: () => void;
  close: () => Promise<void>;
}> {
  let releaseGate!: () => void;
  const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
  let requestCount = 0;
  const server = createServer(async (request, response) => {
    request.setEncoding("utf8");
    let body = "";
    for await (const chunk of request) body += chunk;
    const payload = JSON.parse(body) as { input: unknown[] };
    requestCount++;
    await gate;
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ data: payload.input.map((_, index) => ({ index, embedding: [1, 0] })) }));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = (server.address() as AddressInfo).port;
  const close = () => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return { port, requestCount: () => requestCount, release: releaseGate, close };
}

async function startStagingEmbeddingFixture(options: { failOnRequest?: number } = {}): Promise<{
  port: number;
  requestCount: () => number;
  releaseThirdRequest: () => void;
  close: () => Promise<void>;
}> {
  let requestCount = 0;
  let releaseThirdRequest!: () => void;
  const thirdRequestGate = new Promise<void>((resolve) => { releaseThirdRequest = resolve; });
  const server = createServer(async (request, response) => {
    request.setEncoding("utf8");
    let body = "";
    for await (const chunk of request) body += chunk;
    const payload = JSON.parse(body) as { input: unknown[] };
    requestCount++;
    if (requestCount === 3) await thirdRequestGate;
    if (requestCount === options.failOnRequest) {
      response.writeHead(503, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: "embedding provider unavailable" }));
      return;
    }
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ data: payload.input.map((_, index) => ({ index, embedding: [1, 0] })) }));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = (server.address() as AddressInfo).port;
  const close = () => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return { port, requestCount: () => requestCount, releaseThirdRequest: () => releaseThirdRequest(), close };
}

function testEmbeddingProviderKey(url: string, model: string, dimension: string): string {
  return `api-${createHash("sha256").update([url, model, dimension].join("\n")).digest("hex")}`;
}

async function createRestoreTargetDatabase(): Promise<void> {
  await createDatabase(restoreDbName);
}

async function dropDatabase(name: string): Promise<void> {
  const admin = new pg.Client({ connectionString: adminDsn() });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`).catch(() => {});
  await admin.end().catch(() => {});
}

async function runMigrationProcess(databaseUrl: string, migrationsDir: string): Promise<void> {
  await exec("pnpm", ["exec", "tsx", "../../packages/db/src/migrate.ts"], {
    cwd: process.cwd(),
    env: { ...process.env, DATABASE_URL: databaseUrl, FORGE_MIGRATIONS_DIR: migrationsDir },
  });
}

function startWorker(leaseMs: number, workerEnv: NodeJS.ProcessEnv = {}): ManagedWorker {
  const child = spawn(process.execPath, ["--import", "tsx", "../../apps/worker/src/index.ts"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      DATABASE_URL: workerDbUrl,
      FORGE_SECRET: "recovery-test-secret",
      FORGE_HOOK_TOKEN: "recovery-test-hook",
      FORGE_STORAGE_ROOT: path.join(tempRoot, "worker-storage"),
      FORGE_JOB_LEASE_MS: String(leaseMs),
      NODE_ENV: "test",
      ...workerEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const output: string[] = [];
  child.stdout?.on("data", (chunk: Buffer) => output.push(chunk.toString()));
  child.stderr?.on("data", (chunk: Buffer) => output.push(chunk.toString()));
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  const worker = { child, exit, output };
  workers.add(worker);
  return worker;
}

async function stopWorker(worker: ManagedWorker): Promise<void> {
  if (worker.child.exitCode === null && worker.child.signalCode === null) {
    worker.child.kill("SIGTERM");
    const forceKill = setTimeout(() => worker.child.kill("SIGKILL"), 10_000);
    forceKill.unref();
    await worker.exit;
    clearTimeout(forceKill);
  }
  workers.delete(worker);
}

async function waitForOutput(worker: ManagedWorker, needle: string): Promise<void> {
  await waitFor(async () => worker.output.join(""), (output) => output.includes(needle), `worker output ${needle}`);
}

async function waitFor<T>(fetch: () => Promise<T>, done: (value: T) => boolean, label: string, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T | undefined;
  while (Date.now() < deadline) {
    last = await fetch();
    if (done(last)) return last;
    await delay(100);
  }
  throw new Error(`Timed out waiting for ${label}; last value: ${JSON.stringify(last)}`);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function canRunBackupRestore(): boolean {
  return (hasCommand("pg_dump") && hasCommand("psql"))
    || (Boolean(process.env.FORGE_TEST_POSTGRES_CONTAINER) && hasCommand("docker"));
}

function hasCommand(command: string): boolean {
  return spawnSync(command, ["--version"], { stdio: "ignore" }).status === 0;
}

function postgresUser(): string {
  return new URL(backupDbUrl).username || process.env.PGUSER || process.env.USER || "postgres";
}

async function execFileSyncAsync(command: string, args: string[]): Promise<void> {
  await exec(command, args, { cwd: process.cwd() });
}
