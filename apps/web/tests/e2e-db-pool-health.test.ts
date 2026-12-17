import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { rm } from "node:fs/promises";
import path from "node:path";
import pg from "pg";
import { adminDsn, testDbDsn } from "./helpers/db";
import { freePort } from "./free-port";
import { stopTestServer } from "./server-process";

const exec = promisify(execFile);
const ROOT = process.cwd();
const TEST_DB = `forge_pool_health_${process.pid}`;
const DB_URL = testDbDsn(TEST_DB);
const PORT = await freePort();
const BASE = `http://127.0.0.1:${PORT}`;
const DATA = path.join(ROOT, `data-pool-health-test-${process.pid}`);

let server: ChildProcess | null = null;
let database: pg.Client;
let observer: pg.Client;
let serverOutput = "";

async function waitFor<T>(
  read: () => Promise<T>,
  predicate: (value: T) => boolean,
  description: string,
  timeoutMs = 15_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T | undefined;
  while (Date.now() < deadline) {
    try {
      last = await read();
      if (predicate(last)) return last;
    } catch { /* the server or database may still be starting */ }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`timed out waiting for ${description}; last value: ${JSON.stringify(last)}${serverOutput ? `\n${serverOutput}` : ""}`);
}

async function waitForServer(): Promise<void> {
  await waitFor(async () => {
    try {
      const response = await fetch(`${BASE}/healthz`, { signal: AbortSignal.timeout(1_000) });
      return response.status;
    } catch {
      return 0;
    }
  }, (status) => status === 200, "liveness probe", 90_000);
}

beforeAll(async () => {
  const admin = new pg.Client({ connectionString: adminDsn() });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${TEST_DB}`);
  await admin.end();
  await exec("pnpm", ["exec", "tsx", "../../packages/db/src/migrate.ts"], {
    cwd: ROOT,
    env: { ...process.env, DATABASE_URL: DB_URL, FORGE_MIGRATIONS_DIR: `${ROOT}/drizzle` },
  });
  await rm(DATA, { recursive: true, force: true }).catch(() => {});
  database = new pg.Client({ connectionString: DB_URL });
  observer = new pg.Client({ connectionString: DB_URL });
  await Promise.all([database.connect(), observer.connect()]);

  server = spawn("pnpm", ["exec", "tsx", "src/server/server.ts"], {
    cwd: ROOT,
    detached: true,
    env: {
      ...process.env,
      NODE_ENV: "production",
      DATABASE_URL: DB_URL,
      FORGE_PORT: String(PORT),
      FORGE_SSH_PORT: "0",
      FORGE_STORAGE_ROOT: DATA,
      FORGE_NEXT_DIST_DIR: ".next",
      FORGE_DB_POOL_MAX: "1",
      FORGE_DB_CONNECTION_TIMEOUT_MS: "1000",
      FORGE_DB_IDLE_TIMEOUT_MS: "1000",
      FORGE_JOB_CONCURRENCY: "1",
      FORGE_HOOK_TOKEN: "pool-health-hook-token",
      REDIS_URL: "",
      ANTHROPIC_API_KEY: "",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  server.stdout?.on("data", (chunk: Buffer | string) => { serverOutput = `${serverOutput}${chunk}`.slice(-12_000); });
  server.stderr?.on("data", (chunk: Buffer | string) => { serverOutput = `${serverOutput}${chunk}`.slice(-12_000); });
  await waitForServer();
  await waitFor(async () => serverOutput, (output) => output.includes("[worker:"), "background worker startup");
  await new Promise((resolve) => setTimeout(resolve, 250));
}, 180_000);

afterAll(async () => {
  await stopTestServer(server);
  await Promise.all([database?.end().catch(() => {}), observer?.end().catch(() => {})]);
  const admin = new pg.Client({ connectionString: adminDsn() });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`).catch(() => {});
  await admin.end();
  await rm(DATA, { recursive: true, force: true }).catch(() => {});
}, 60_000);

describe("database pool exhaustion health behavior", () => {
  it("shares the configured connection budget with production Next route bundles", async () => {
    const suffix = `${process.pid}`;
    await database.query("BEGIN");
    await database.query("LOCK TABLE repositories IN ACCESS EXCLUSIVE MODE");
    const hook = fetch(`${BASE}/internal/hooks/post-receive`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-forge-hook-token": "pool-health-hook-token" },
      body: JSON.stringify({ org: "missing", repo: "missing", updates: [] }),
      signal: AbortSignal.timeout(30_000),
    }).then(async (response) => ({ status: response.status, body: await response.text() }));

    try {
      await waitFor(async () => {
        const result = await observer.query<{ blocked: boolean }>(`
          SELECT EXISTS (
            SELECT 1 FROM pg_stat_activity
            WHERE application_name = 'forge'
              AND datname = current_database()
              AND wait_event_type = 'Lock'
              AND query ILIKE '%repositories%'
          ) AS blocked
        `);
        return result.rows[0]?.blocked ?? false;
      }, Boolean, "production hook to hold the configured database connection");

      let signupSettled = false;
      const signup = fetch(`${BASE}/api/auth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: `pool-${suffix}@example.test`,
          handle: `poolhealth${suffix}`,
          name: "Pool health integration",
          password: "pool-health-test-password",
        }),
      }).then((response) => {
        signupSettled = true;
        return response;
      });
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(signupSettled).toBe(false);

      const result = await observer.query<{ count: string }>(`
        SELECT count(*)::text AS count FROM pg_stat_activity
        WHERE application_name = 'forge' AND datname = current_database()
      `);
      expect(Number(result.rows[0]?.count ?? 0)).toBe(1);

      await database.query("ROLLBACK");
      await hook;
      expect((await signup).status).toBe(200);
    } finally {
      await database.query("ROLLBACK").catch(() => {});
      await hook.catch(() => {});
    }
  }, 30_000);

  it("degrades readiness quickly while preserving liveness and shutdown", async () => {
    await database.query("BEGIN");
    await database.query("LOCK TABLE repositories IN ACCESS EXCLUSIVE MODE");
    const pendingHook = fetch(`${BASE}/internal/hooks/post-receive`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-forge-hook-token": "pool-health-hook-token" },
      body: JSON.stringify({ org: "missing", repo: "missing", updates: [] }),
      signal: AbortSignal.timeout(60_000),
    }).then(async (response) => ({ status: response.status, body: await response.text() }))
      .catch((error: unknown) => ({ status: 0, body: String(error) }));

    try {
      const blocked = await waitFor(async () => {
        const result = await observer.query<{ blocked: boolean }>(`
          SELECT EXISTS (
            SELECT 1 FROM pg_stat_activity
            WHERE application_name = 'forge'
              AND datname = current_database()
              AND wait_event_type = 'Lock'
              AND query ILIKE '%repositories%'
          ) AS blocked
        `);
        return result.rows[0]?.blocked ?? false;
      }, Boolean, "hook request holding the only pool connection");
      expect(blocked).toBe(true);

      const readyStartedAt = Date.now();
      const ready = await fetch(`${BASE}/healthz/ready`, { signal: AbortSignal.timeout(3_000) });
      expect(ready.status).toBe(503);
      expect(await ready.json()).toEqual({ ok: false, db: false, error: "database unavailable" });
      expect(Date.now() - readyStartedAt).toBeLessThan(2_500);

      const liveStartedAt = Date.now();
      const live = await fetch(`${BASE}/healthz`, { signal: AbortSignal.timeout(1_000) });
      expect(live.status).toBe(200);
      expect(await live.text()).toBe("ok");
      expect(Date.now() - liveStartedAt).toBeLessThan(500);

      const child = server;
      if (!child?.pid) throw new Error("test server has no process id");
      const childExit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
        child.once("exit", (code, signal) => resolve({ code, signal }));
      });
      process.kill(-child.pid, "SIGTERM");
      await waitFor(async () => {
        try {
          const response = await fetch(`${BASE}/healthz`, { signal: AbortSignal.timeout(500) });
          return response.status !== 200;
        } catch {
          return true;
        }
      }, Boolean, "HTTP listener to stop accepting requests", 3_000);

      await database.query("ROLLBACK");
      const hook = await pendingHook;
      // Graceful shutdown may drain the request to its sanitized 500, or close
      // the stalled socket after stopping acceptance. Both outcomes must be
      // bounded; the server itself must still exit after the database frees.
      expect([0, 500], `${hook.body}\n${serverOutput}`).toContain(hook.status);
      if (hook.status === 500) expect(hook.body).toBe("internal server error");
      else expect(hook.body).toContain("TypeError: fetch failed");
      const exit = await Promise.race([
        childExit,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("server did not finish shutdown after the blocked query was released")), 5_000)),
      ]);
      expect(exit.code === 0 || exit.signal === "SIGTERM").toBe(true);
      expect(serverOutput).toContain("SIGTERM received — draining");
    } finally {
      await database.query("ROLLBACK").catch(() => {});
    }
  }, 75_000);
});
