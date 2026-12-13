// E2E: verify a fresh demo seed is ready before the web server starts.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import pg from "pg";
import { embedLocal } from "@forge/ai";
import { adminDsn, testDbDsn } from "./helpers/db";
import { freePort } from "./free-port";
import { stopTestServer } from "./server-process";

const exec = promisify(execFile);
const WEB = process.cwd();
const TSX = path.join(WEB, "node_modules/tsx/dist/cli.mjs");
const TEST_DB = `forge_seed_${process.pid}`;
const DATA = path.join(WEB, `data-seed-test-${process.pid}`);
const NEXT_DIST = `.next-seed-test-${process.pid}`;
const PASSWORD = "seed-test-password";
const PORT = await freePort();
const BASE = `http://localhost:${PORT}`;
const db = new pg.Client({ connectionString: testDbDsn(TEST_DB) });

let server: ChildProcess | null = null;
let firstPat = "";
let secondPat = "";
let sessionCookie = "";

function testEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    ...overrides,
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    DATABASE_URL: testDbDsn(TEST_DB),
    FORGE_STORAGE_ROOT: DATA,
    FORGE_NEXT_DIST_DIR: NEXT_DIST,
    FORGE_DEMO_PASSWORD: PASSWORD,
    FORGE_AI_REQUESTS_PER_USER_DAY: "2",
    FORGE_AI_TOKENS_PER_USER_DAY: "100",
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

function cursorPageUrl(html: string, path: string, direction: "older" | "newer"): string {
  const escapedPath = path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`href="(${escapedPath}\\?direction=${direction}&amp;cursor=[^"]+)"`).exec(html);
  if (!match) throw new Error(`missing ${direction} pagination link for ${path}`);
  return new URL(match[1]!.replaceAll("&amp;", "&"), BASE).toString();
}

function mainContent(html: string): string {
  // Next streams pages behind loading.tsx fallbacks. Inspect the completed
  // route subtree instead of only the first <main> chunk, which may be the
  // initial loading shell.
  const root = /<div\b[^>]*\bclass="(?:org-page|workspace-page)"[^>]*>/.exec(html);
  if (root) {
    const divTags = /<\/?div\b[^>]*>/g;
    divTags.lastIndex = root.index;
    let depth = 0;
    let tag: RegExpExecArray | null;
    while ((tag = divTags.exec(html))) {
      depth += tag[0].startsWith("</") ? -1 : 1;
      if (depth === 0) return html.slice(root.index, divTags.lastIndex);
    }
    throw new Error("rendered workspace container is not closed");
  }

  const main = /<main\b[^>]*>([\s\S]*?)<\/main>/.exec(html);
  if (!main) throw new Error("rendered page is missing its main content");
  return main[1]!;
}

async function waitForServer(timeoutMs = 180_000): Promise<void> {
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
  await exec("rm", ["-rf", path.join(WEB, NEXT_DIST)]).catch(() => {});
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
        FORGE_EMBEDDINGS_URL: "",
      }),
      stdio: "ignore",
    });
    await waitForServer();

    const repository = await fetch(`${BASE}/acme/iris`);
    expect(repository.status).toBe(200);
    expect(await repository.text()).toContain("Repository files on main");
    const branchResponse = await fetch(`${BASE}/api/acme/iris/branches`);
    expect(branchResponse.status).toBe(200);
    expect((await branchResponse.json() as { branches: string[] }).branches).toContain("i3-admin-revocation");

    const login = await fetch(`${BASE}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "ada@acme.dev", password: PASSWORD }),
    });
    expect(login.status).toBe(200);
    const cookieHeader = login.headers.get("set-cookie") ?? "";
    expect(cookieHeader).toContain("forge_session=");
    sessionCookie = cookieHeader.match(/forge_session=[^;]+/)?.[0] ?? "";
    expect(sessionCookie).toMatch(/^forge_session=.+/);
  }, 240_000);

  it("pages organization and dashboard repositories without skipping cursor ties", async () => {
    await db.query(`
      INSERT INTO repositories (org_id, name, visibility, default_branch, updated_at)
      SELECT o.id, 'cursor-page-' || lpad(n::text, 2, '0'), 'public', 'main',
             now() + interval '1 day'
      FROM organizations o CROSS JOIN generate_series(1, 35) AS n
      WHERE o.slug = 'acme'
    `);
    await db.query(`
      INSERT INTO repositories (org_id, name, visibility, default_branch, updated_at)
      SELECT id, 'cursor-private', 'private', 'main', now() + interval '2 days'
      FROM organizations WHERE slug = 'acme'
    `);

    for (const path of ["/acme", "/"]) {
      const firstResponse = await fetch(`${BASE}${path}`);
      expect(firstResponse.status).toBe(200);
      const firstPage = await firstResponse.text();
      const firstContent = mainContent(firstPage);
      expect(firstContent).toContain("cursor-page-35");
      expect(firstContent).not.toContain("cursor-page-01");
      expect(firstContent).not.toContain("cursor-private");

      const malformedCursorResponse = await fetch(`${BASE}${path}?direction=newer&cursor=invalid`);
      expect(malformedCursorResponse.status).toBe(200);
      const malformedCursorPage = await malformedCursorResponse.text();
      const malformedCursorContent = mainContent(malformedCursorPage);
      expect(malformedCursorContent).toContain("cursor-page-35");
      expect(malformedCursorContent).not.toContain("cursor-page-01");

      const secondResponse = await fetch(cursorPageUrl(firstPage, path, "older"));
      expect(secondResponse.status).toBe(200);
      const secondPage = await secondResponse.text();
      const secondContent = mainContent(secondPage);
      expect(secondContent).toContain("cursor-page-01");
      expect(secondContent).not.toContain("cursor-page-35");

      const previousResponse = await fetch(cursorPageUrl(secondPage, path, "newer"));
      expect(previousResponse.status).toBe(200);
      const previousPage = await previousResponse.text();
      const previousContent = mainContent(previousPage);
      expect(previousContent).toContain("cursor-page-35");
      expect(previousContent).not.toContain("cursor-page-01");
    }
  });

  it("finds semantic matches and enforces authenticated AI usage budgets atomically", async () => {
    const repo = await db.query<{ id: number }>(`
      INSERT INTO repositories (org_id, name, visibility, default_branch)
      SELECT id, 'search-index-fixture', 'public', 'main'
      FROM organizations WHERE slug = 'acme'
      RETURNING id
    `);
    const repoId = repo.rows[0]!.id;
    const commitSha = "b".repeat(40);
    await db.query(
      `INSERT INTO branches (repo_id, name, commit_sha, is_default) VALUES ($1, 'main', $2, true)`,
      [repoId, commitSha],
    );
    await db.query(
      `INSERT INTO embedding_indexes (repo_id, branch, commit_sha, provider_key, dimension, status)
       VALUES ($1, 'main', $2, 'local-hash-v1', 256, 'ready')`,
      [repoId, commitSha],
    );

    const query = "locate the unique highlighted needle in the source code";
    const queryVector = embedLocal(query, null);
    const arrayLiteral = (vector: number[]) => `{${vector.join(",")}}`;
    await db.query(`
      INSERT INTO embeddings (repo_id, branch, path, line_start, line_end, kind, content, embedding)
      SELECT $1, 'main',
             CASE WHEN n = 2201 THEN 'semantic/needle.ts' ELSE 'noise/' || n || '.ts' END,
             1, 1, 'text',
             CASE WHEN n = 2201 THEN 'unique highlighted needle in source code'
                  ELSE 'unrelated filler chunk' END,
             CASE WHEN n = 2201 THEN $2::real[] ELSE $3::real[] END
      FROM generate_series(1, 2201) AS n
    `, [repoId, arrayLiteral(queryVector), arrayLiteral(new Array(256).fill(0))]);
    const plan = await db.query<{ "QUERY PLAN": string }>(`
      EXPLAIN (COSTS OFF)
      SELECT id FROM embeddings
      ORDER BY search_embedding <-> forge_embedding_projection($1::real[])
      LIMIT 300
    `, [arrayLiteral(queryVector)]);
    expect(plan.rows.map((row) => row["QUERY PLAN"]).join("\n")).toContain("emb_search_cube_idx");

    const literal = await fetch(`${BASE}/api/search`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: sessionCookie },
      body: JSON.stringify({ q: "unlikely-literal-search-no-match", mode: "literal" }),
    });
    expect(literal.status).toBe(200);
    const unchargedLiteral = await db.query("SELECT request_count FROM ai_usage_daily WHERE user_id = (SELECT id FROM users WHERE email = 'ada@acme.dev')");
    expect(unchargedLiteral.rows).toHaveLength(0);

    const oversized = await fetch(`${BASE}/api/search`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: sessionCookie },
      body: JSON.stringify({ q: "x".repeat(400) }),
    });
    expect(oversized.status).toBe(429);
    expect(oversized.headers.get("retry-after")).toBeTruthy();
    const oversizedBody = await oversized.json() as { code: string; error: string; usage: { requestsUsed: number } };
    expect(oversizedBody.code).toBe("AI_DAILY_TOKEN_LIMIT");
    expect(oversizedBody.error).toContain("estimated tokens per day");
    expect(oversizedBody.usage.requestsUsed).toBe(0);

    const searchRequests = await Promise.all(Array.from({ length: 5 }, () => fetch(`${BASE}/api/search`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: sessionCookie },
      body: JSON.stringify({ q: query, repoId }),
    })));
    const requestSummaries = await Promise.all(searchRequests.map(async (response) => ({
      status: response.status,
      body: (await response.clone().text()).slice(0, 300),
    })));
    expect(searchRequests.filter((response) => response.status === 200), JSON.stringify(requestSummaries)).toHaveLength(2);
    expect(searchRequests.filter((response) => response.status === 429), JSON.stringify(requestSummaries)).toHaveLength(3);
    const successfulResponse = searchRequests.find((response) => response.status === 200)!;
    const responseBody = await successfulResponse.text();
    const result = JSON.parse(responseBody) as {
      mode: string;
      embeddingModel: string;
      results: Array<{ path: string; score: number }>;
      scanned: number;
    };
    expect(result.mode).toBe("semantic");
    expect(result.embeddingModel).toBe("local-hash-v1");
    expect(result.results[0]?.path).toBe("semantic/needle.ts");
    expect(result.results[0]?.score).toBeGreaterThan(0.99);
    expect(result.scanned).toBeLessThanOrEqual(300);
    const limitedResponse = searchRequests.find((response) => response.status === 429)!;
    const limitBody = await limitedResponse.json() as { code: string; usage: { requestsUsed: number } };
    expect(limitBody.code).toBe("AI_DAILY_REQUEST_LIMIT");
    expect(limitBody.usage.requestsUsed).toBe(2);
  });
});
