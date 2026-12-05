import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFile, spawn } from "node:child_process";
import { rm } from "node:fs/promises";
import { promisify } from "node:util";
import path from "node:path";
import pg from "pg";
import { adminDsn, testDbDsn } from "./helpers/db";
import { freePort } from "./free-port";
import { stopTestServer } from "./server-process";

const exec = promisify(execFile);
const PORT = await freePort();
const BASE = `http://localhost:${PORT}`;
const TEST_DB = "forge_signup_rate_test";
const ROOT = process.cwd();
const DATA = path.join(ROOT, "data-signup-rate-test");
const NEXT_DIST = `.next-signup-rate-test-${process.pid}`;
let server: ReturnType<typeof spawn> | null = null;
const db = new pg.Client({ connectionString: testDbDsn(TEST_DB) });

async function waitForServer(timeoutMs = 90_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(`${BASE}/login`)).ok) return;
    } catch { /* not ready */ }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error("signup rate-limit test server did not start in time");
}

async function register(email: string, handle: string, forwardedFor: string): Promise<Response> {
  return fetch(`${BASE}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Forwarded-For": forwardedFor },
    body: JSON.stringify({ email, name: handle, handle, password: "longpassword1" }),
  });
}

beforeAll(async () => {
  const admin = new pg.Client({ connectionString: adminDsn() });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${TEST_DB}`);
  await admin.end();
  await exec("pnpm", ["exec", "tsx", "../../packages/db/src/migrate.ts"], {
    cwd: ROOT,
    env: { ...process.env, DATABASE_URL: testDbDsn(TEST_DB), FORGE_MIGRATIONS_DIR: `${ROOT}/drizzle` },
  });
  await rm(DATA, { recursive: true, force: true }).catch(() => {});
  await db.connect();
  server = spawn("pnpm", ["exec", "tsx", "src/server/server.ts"], {
    cwd: ROOT,
    detached: true,
    env: {
      ...process.env,
      FORGE_PORT: String(PORT),
      FORGE_SSH_PORT: "0",
      DATABASE_URL: testDbDsn(TEST_DB),
      FORGE_STORAGE_ROOT: DATA,
      FORGE_NEXT_DIST_DIR: NEXT_DIST,
      FORGE_TRUSTED_PROXY_CIDRS: "",
      FORGE_SIGNUP_RATE_LIMIT: "2",
      FORGE_SIGNUP_RATE_WINDOW_SECONDS: "60",
      FORGE_LOGIN_IP_RATE_LIMIT: "5",
      REDIS_URL: process.env.FORGE_TEST_REDIS_URL ?? "",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  server.stdout?.on("data", () => {});
  server.stderr?.on("data", () => {});
  await waitForServer();
}, 180_000);

afterAll(async () => {
  await stopTestServer(server);
  await db.end().catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 1000));
  const admin = new pg.Client({ connectionString: adminDsn() });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`);
  await admin.end();
  await rm(path.join(ROOT, NEXT_DIST), { recursive: true, force: true }).catch(() => {});
  await rm(DATA, { recursive: true, force: true }).catch(() => {});
}, 60_000);

describe("auth rate limiting", () => {
  it("cannot be bypassed by rotating a client-supplied forwarding header", async () => {
    expect((await register("signup-one@test.dev", "signup-one", "198.51.100.1")).status).toBe(200);
    expect((await register("signup-two@test.dev", "signup-two", "198.51.100.2")).status).toBe(200);

    const blocked = await register("signup-three@test.dev", "signup-three", "198.51.100.3");
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get("Retry-After"))).toBeGreaterThan(0);

    const stillBlocked = await register("signup-four@test.dev", "signup-four", "203.0.113.8");
    expect(stillBlocked.status).toBe(429);
    const result = await db.query("SELECT count(*)::int AS count FROM users");
    expect(result.rows[0]?.count).toBe(2);
  });

  it("caps login password checks across distinct account names from one IP", async () => {
    const responses = await Promise.all(Array.from({ length: 8 }, (_, index) => fetch(`${BASE}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: `spray-${index}@test.dev`, password: "wrong-password" }),
    })));

    expect(responses.filter((response) => response.status === 401)).toHaveLength(5);
    expect(responses.filter((response) => response.status === 429)).toHaveLength(3);
    const limited = await db.query<{ action: string }>(
      `SELECT action FROM audit_log WHERE action = 'auth.login_ip_limited'`,
    );
    expect(limited.rows).toHaveLength(1);
  });
});
