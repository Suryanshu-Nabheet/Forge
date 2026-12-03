// E2E: verify a fresh demo seed is ready before the web server starts.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import pg from "pg";
import { adminDsn, testDbDsn } from "./helpers/db";
import { freePort } from "./free-port";
import { stopTestServer } from "./server-process";

const exec = promisify(execFile);
const WEB = process.cwd();
const TSX = path.join(WEB, "node_modules/tsx/dist/cli.mjs");
const TEST_DB = "forge_seed_test";
const DATA = path.join(WEB, "data-seed-test");
const PASSWORD = "seed-test-password";
const PORT = await freePort();
const BASE = `http://localhost:${PORT}`;
const db = new pg.Client({ connectionString: testDbDsn(TEST_DB) });

let server: ChildProcess | null = null;
let firstPat = "";
let secondPat = "";

function testEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    ...overrides,
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    DATABASE_URL: testDbDsn(TEST_DB),
    FORGE_STORAGE_ROOT: DATA,
    FORGE_DEMO_PASSWORD: PASSWORD,
  };
}

async function runSeed(nodeEnv = "test") {
  return exec(process.execPath, [TSX, "scripts/seed.ts"], {
    cwd: WEB,
    env: testEnv({ NODE_ENV: nodeEnv }),
  });
}

function patFrom(output: string): string {
  const match = /PAT:\s+(forge_pat_[^\s]+)/.exec(output);
  if (!match) throw new Error("seed output did not include a PAT");
  return match[1]!;
}

async function waitForServer(timeoutMs = 90_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${BASE}/login`);
      if (response.ok) return;
    } catch { /* server is still starting */ }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error("seed E2E server did not start in time");
}

beforeAll(async () => {
  const admin = new pg.Client({ connectionString: adminDsn() });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE);`);
  await admin.query(`CREATE DATABASE ${TEST_DB};`);
  await admin.end();

  await exec(process.execPath, [TSX, "../../packages/db/src/migrate.ts"], {
    cwd: WEB,
    env: testEnv({ FORGE_MIGRATIONS_DIR: path.join(WEB, "drizzle") }),
  });
  const cosineDb = new pg.Client({ connectionString: testDbDsn(TEST_DB) });
  await cosineDb.connect();
  await cosineDb.query(`
    CREATE OR REPLACE FUNCTION cosine_distance(a real[], b real[]) RETURNS real AS $$
      SELECT 1.0 - (SELECT sum(x*y) FROM unnest(a,b) AS t(x,y));
    $$ LANGUAGE SQL IMMUTABLE;
  `);
  await cosineDb.end();
  await db.connect();
}, 300_000);

afterAll(async () => {
  await stopTestServer(server);
  await db.end().catch(() => {});
  await exec("rm", ["-rf", DATA]).catch(() => {});
  const admin = new pg.Client({ connectionString: adminDsn() });
  await admin.connect().catch(() => {});
  await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE);`).catch(() => {});
  await admin.end().catch(() => {});
});

describe("first-run demo seed", () => {
  it("refuses to create demo accounts in production", async () => {
    let failure: unknown;
    try {
      await runSeed("production");
    } catch (error) {
      failure = error;
    }
    expect(String((failure as { stderr?: string } | undefined)?.stderr ?? failure)).toContain("disabled in production");
    const users = await db.query(`SELECT count(*)::int AS n FROM users`);
    expect(users.rows[0]!.n).toBe(0);
  });

  it("imports demo refs and creates linked PR work before the server starts", async () => {
    const result = await runSeed();
    firstPat = patFrom(result.stdout);

    const branchRows = await db.query<{ name: string }>(
      `SELECT b.name FROM branches b JOIN repositories r ON r.id = b.repo_id WHERE r.name = 'iris' ORDER BY b.name`,
    );
    expect(branchRows.rows.map((row) => row.name)).toEqual(["i3-admin-revocation", "main"]);

    const prRows = await db.query<{ id: number; number: number; head_branch: string; status: string }>(
      `SELECT id, number, head_branch, status FROM pull_requests WHERE repo_id = (SELECT id FROM repositories WHERE name = 'iris')`,
    );
    expect(prRows.rows).toHaveLength(1);
    expect(prRows.rows[0]).toMatchObject({ number: 1, head_branch: "i3-admin-revocation", status: "open" });

    const intent = await db.query<{ status: string; linked_pr_id: number | null }>(
      `SELECT status, linked_pr_id FROM intents WHERE number = 3 AND repo_id = (SELECT id FROM repositories WHERE name = 'iris')`,
    );
    expect(intent.rows[0]).toMatchObject({ status: "in_review", linked_pr_id: prRows.rows[0]!.id });

    const jobs = await db.query<{ queue: string; n: number }>(
      `SELECT queue, count(*)::int AS n FROM job_queue GROUP BY queue ORDER BY queue COLLATE "C"`,
    );
    expect(jobs.rows).toEqual([
      { queue: "pr_review", n: 1 },
      { queue: "preview_build", n: 1 },
      { queue: "semantic_index", n: 2 },
    ]);
  });

  it("repairs safely on rerun and revokes the previous demo PAT", async () => {
    const before = await db.query<{ queue: string; n: number }>(
      `SELECT queue, count(*)::int AS n FROM job_queue GROUP BY queue ORDER BY queue COLLATE "C"`,
    );
    const result = await runSeed();
    secondPat = patFrom(result.stdout);

    const after = await db.query<{ queue: string; n: number }>(
      `SELECT queue, count(*)::int AS n FROM job_queue GROUP BY queue ORDER BY queue COLLATE "C"`,
    );
    expect(after.rows).toEqual(before.rows);

    const tokens = await db.query<{ token_hash: string; revoked_at: Date | null }>(
      `SELECT token_hash, revoked_at FROM personal_access_tokens WHERE name = 'seed' ORDER BY id`,
    );
    const hash = (token: string) => createHash("sha256").update(token).digest("hex");
    expect(tokens.rows).toHaveLength(2);
    expect(tokens.rows[0]!.token_hash).toBe(hash(firstPat));
    expect(tokens.rows[0]!.revoked_at).not.toBeNull();
    expect(tokens.rows[1]!.token_hash).toBe(hash(secondPat));
    expect(tokens.rows[1]!.revoked_at).toBeNull();
  });

  it("serves the seeded repository and accepts the configured demo password", async () => {
    server = spawn(process.execPath, [TSX, "src/server/server.ts"], {
      cwd: WEB,
      detached: true,
      env: testEnv({
        NODE_ENV: "development",
        FORGE_PORT: String(PORT),
        FORGE_SSH_PORT: "0",
        ANTHROPIC_API_KEY: "",
      }),
      stdio: "ignore",
    });
    await waitForServer();

    const repository = await fetch(`${BASE}/acme/iris`);
    expect(repository.status).toBe(200);
    expect(await repository.text()).toContain("i3-admin-revocation");

    const login = await fetch(`${BASE}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "ada@acme.dev", password: PASSWORD }),
    });
    expect(login.status).toBe(200);
    expect(login.headers.get("set-cookie")).toContain("forge_session=");
  });
});
