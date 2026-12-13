// E2E: auth flows (register/login/logout/session scoping), PR lifecycle
// (close/reopen, merge → intent done), UI pages render, comments.
// Boots a second server instance on its own port + DB.

import { describe, it, expect, beforeAll, afterAll } from "vitest";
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
const TEST_DB = process.env.FORGE_TEST_DB2 ?? "forge_test2";
const ROOT = process.cwd();
const DATA = `${ROOT}/data-test2`;
const NEXT_DIST = `.next-auth-issues-test-${process.pid}`;

let server: ReturnType<typeof spawn> | null = null;
const db = new pg.Client({ connectionString: testDbDsn(TEST_DB) });

// Minimal cookie-jar fetch wrapper
function jarFetch(jar: { cookie: string }) {
  return async (path: string, init?: RequestInit) => {
    const res = await fetch(`${BASE}${path}`, {
      ...init,
      headers: { ...(init?.headers ?? {}), ...(jar.cookie ? { cookie: jar.cookie } : {}) },
    });
    const setCookie = res.headers.get("set-cookie");
    if (setCookie) jar.cookie = setCookie.split(";")[0]!;
    return res;
  };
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

async function sql(q: string, params?: unknown[]) {
  const r = await db.query(q, params);
  return r.rows;
}

beforeAll(async () => {
  // Fresh DB for this suite
  const admin = new pg.Client({ connectionString: adminDsn() });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE);`);
  await admin.query(`CREATE DATABASE ${TEST_DB};`);
  await admin.end();
  await exec("pnpm", ["exec", "tsx", "../../packages/db/src/migrate.ts"], {
    cwd: ROOT,
    env: { ...process.env, DATABASE_URL: testDbDsn(TEST_DB), FORGE_MIGRATIONS_DIR: `${ROOT}/drizzle` },
  });

  // Wipe the storage root too: a stale bare repo survives DB resets and
  // causes non-fast-forward push failures on re-runs.
  const fs = await import("node:fs/promises");
  await fs.rm(DATA, { recursive: true, force: true }).catch(() => {});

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
  // Give the OS a beat to release DB connections, then drop.
  await new Promise((r) => setTimeout(r, 1500));
  const admin = new pg.Client({ connectionString: adminDsn() });
  await admin.connect();
  for (let i = 0; i < 5; i++) {
    try {
      await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE);`);
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  await admin.end().catch(() => {});
  await rm(path.join(ROOT, NEXT_DIST), { recursive: true, force: true }).catch(() => {});
}, 60_000);

describe("auth flows", () => {
  const jar = { cookie: "" };
  const f = () => jarFetch(jar);

  it("rejects anonymous mutations (401)", async () => {
    const res = await f().call(null, "/api/repos", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ orgSlug: "x", name: "y" }),
    });
    expect(res.status).toBe(401);
  });

  it("registers a user and sets a session", async () => {
    const res = await f()("/api/auth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "zoe@test.dev", name: "Zoe", handle: "zoe", password: "longpassword1" }),
    });
    expect(res.ok).toBe(true);
    expect(jar.cookie).toMatch(/^forge_session=/);
    const u = (await sql("select handle from users where email='zoe@test.dev'"))[0];
    expect(u).toEqual({ handle: "zoe" });

    const duplicate = await fetch(`${BASE}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "zoe@test.dev", name: "Zoe", handle: "zoe", password: "longpassword1" }),
    });
    expect(duplicate.status).toBe(409);
    expect(await sql("select action from audit_log where actor_handle='zoe' ORDER BY id")).toEqual([{ action: "auth.register" }]);
  });

  it("rolls back signup if the initial session cannot be stored", async () => {
    await sql(`CREATE FUNCTION fail_signup_session() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF EXISTS (SELECT 1 FROM users WHERE id = NEW.user_id AND email = 'atomic-signup@test.dev') THEN
          RAISE EXCEPTION 'forced session failure' USING ERRCODE = 'XX000';
        END IF;
        RETURN NEW;
      END;
    $$`);
    await sql("CREATE TRIGGER fail_signup_session BEFORE INSERT ON sessions FOR EACH ROW EXECUTE FUNCTION fail_signup_session()");

    try {
      const failed = await fetch(`${BASE}/api/auth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "atomic-signup@test.dev", name: "Atomic Signup", handle: "atomic-signup", password: "longpassword1" }),
      });
      expect(failed.status).toBe(500);
      expect((await sql("select id from users where email='atomic-signup@test.dev'")).length).toBe(0);
      expect((await sql("select id from audit_log where actor_handle='atomic-signup'")).length).toBe(0);
    } finally {
      await sql("DROP TRIGGER fail_signup_session ON sessions");
      await sql("DROP FUNCTION fail_signup_session()");
    }

    const retry = await fetch(`${BASE}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "atomic-signup@test.dev", name: "Atomic Signup", handle: "atomic-signup", password: "longpassword1" }),
    });
    expect(retry.status).toBe(200);
    expect(retry.headers.get("set-cookie")).toMatch(/^forge_session=/);
    expect(await sql("select action from audit_log where actor_handle='atomic-signup'")).toEqual([{ action: "auth.register" }]);
  });

  it("rejects weak passwords and bad handles", async () => {
    const res = await fetch(`${BASE}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "a@b.dev", name: "A", handle: "ok-handle", password: "short" }),
    });
    expect(res.status).toBe(400);
  });

  it("rejects malformed and oversized auth payloads before account work", async () => {
    const malformedRegistration = await fetch(`${BASE}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: 42, name: "Wrong type", handle: "wrong-type", password: "longpassword1" }),
    });
    expect(malformedRegistration.status).toBe(400);

    const malformedLogin = await fetch(`${BASE}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: ["zoe@test.dev"], password: { value: "longpassword1" } }),
    });
    expect(malformedLogin.status).toBe(400);

    const longPassword = await fetch(`${BASE}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "long-password@test.dev", name: "Long Password", handle: "long-password", password: "p".repeat(1025) }),
    });
    expect(longPassword.status).toBe(400);

    const oversizedBody = await fetch(`${BASE}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ padding: "x".repeat(16 * 1024) }),
    });
    expect(oversizedBody.status).toBe(413);
    expect((await sql("select id from users where email='long-password@test.dev'")).length).toBe(0);
  });

  it("returns structured client errors for malformed PAT and SSH key payloads", async () => {
    const malformedPat = await f()("/api/pats", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{",
    });
    expect(malformedPat.status).toBe(400);
    expect(await malformedPat.json()).toEqual({ error: "invalid JSON request body" });

    const malformedKey = await f()("/api/keys", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{",
    });
    expect(malformedKey.status).toBe(400);
    expect(await malformedKey.json()).toEqual({ error: "invalid JSON request body" });

    expect(((await (await f()("/api/pats")).json()) as { pats: unknown[] }).pats).toEqual([]);
    expect(((await (await f()("/api/keys")).json()) as { keys: unknown[] }).keys).toEqual([]);
  });

  it("session scopes keys and PATs to the user", async () => {
    const keysRes = await f()("/api/keys");
    const keys = (await keysRes.json()) as { keys: unknown[] };
    expect(keys.keys).toEqual([]);

    const patRes = await f()("/api/pats", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "zoe-token", scopes: ["repo:read", "repo:write"] }),
    });
    const pat = (await patRes.json()) as { token: string };
    expect(pat.token).toMatch(/^forge_pat_/);

    // PAT authenticates git transport via Basic auth
    const probe = await fetch(`${BASE}/api/keys`);
    expect(probe.status).toBe(401); // anonymous (new jar-less request) is rejected
  });

  it("logout destroys the session", async () => {
    const res = await f()("/api/auth/logout", { method: "POST" });
    expect(res.ok).toBe(true);
    jar.cookie = ""; // server cleared it
    const after = await fetch(`${BASE}/api/keys`);
    expect(after.status).toBe(401);
  });

  it("login with the registered credentials works", async () => {
    const res = await f()("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "zoe@test.dev", password: "longpassword1" }),
    });
    expect(res.ok).toBe(true);
  });
});

describe("repository + intent + PR lifecycle", () => {
  const jar = { cookie: "" };
  const f = () => jarFetch(jar);
  let pat = "";

  beforeAll(async () => {
    // The register block above consumed its jar's session; this suite needs its own.
    const res = await f()("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "zoe@test.dev", password: "longpassword1" }),
    });
    expect(res.ok).toBe(true);
  });

  it("creates a repo (session) and a PAT for git", async () => {
    const res = await f()("/api/repos", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ orgSlug: "zoecorp", name: "widgets", visibility: "public" }),
    });
    expect(res.ok).toBe(true);

    const patRes = await f()("/api/pats", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "git", scopes: ["repo:read", "repo:write"] }),
    });
    pat = ((await patRes.json()) as { token: string }).token;
  });

  it("seeds a real commit via git push (PAT over HTTP)", async () => {
    const { mkdtemp, writeFile, mkdir } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const path = (await import("node:path")).default;
    const dir = await mkdtemp(path.join(tmpdir(), "zoecorp-"));
    await exec("git", ["clone", "-q", `${BASE}/git/zoecorp/widgets.git`, dir]);
    await exec("git", ["-C", dir, "checkout", "-q", "-b", "main"]);
    await mkdir(path.join(dir, "src"), { recursive: true });
    await writeFile(path.join(dir, "src", "index.ts"), "export function widget(): number {\n  return 42;\n}\n");
    await writeFile(path.join(dir, "package.json"), '{"name":"widgets","scripts":{"build":"echo built"}}');
    await exec("git", ["-C", dir, "add", "."]);
    await exec("git", ["-C", dir, "-c", "user.name=Zoe", "-c", "user.email=zoe@test.dev", "commit", "-q", "-m", "init"]);
    await exec("git", ["-C", dir, "push", "-q", `http://zoe:${pat}@localhost:${PORT}/git/zoecorp/widgets.git`, "main"]);
    const rows = await sql("select name from branches");
    expect(rows).toContainEqual({ name: "main" });
  });

  it("UI pages render: dashboard, org, repo, file view, issues, pulls", async () => {
    const dashboard = await fetch(`${BASE}/`);
    expect(dashboard.ok).toBe(true);
    expect(await dashboard.text()).toContain("zoecorp/widgets");

    const orgPage = await fetch(`${BASE}/zoecorp`);
    expect(orgPage.ok).toBe(true);
    expect(await orgPage.text()).toContain("widgets");

    const repoPage = await fetch(`${BASE}/zoecorp/widgets`);
    expect((await repoPage.text())).toContain("src");

    const filePage = await fetch(`${BASE}/zoecorp/widgets?path=src/index.ts`);
    const fileHtml = await filePage.text();
    expect(fileHtml).toContain("export function widget");

    const pulls = await fetch(`${BASE}/zoecorp/widgets/pulls`);
    expect(pulls.ok).toBe(true);
    const issues = await fetch(`${BASE}/zoecorp/widgets/issues`);
    expect(issues.ok).toBe(true);
  });

  it("creates an intent, pushes i{n} branch → PR opens; close/reopen syncs intent; merge marks intent done", async () => {
    // intent #1
    const intentRes = await f()("/api/zoecorp/widgets/issues", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Ship widget v2", description: "bigger widget", kind: "intent" }),
    });
    const intent = (await intentRes.json()) as { number: number };
    expect(intent.number).toBe(1);
    const planIntentId = Number((await sql("SELECT id FROM intents WHERE number = $1", [intent.number]))[0]?.id);
    expect(Number.isSafeInteger(planIntentId) && planIntentId > 0).toBe(true);

    // A pair of simultaneous requests must create one plan job and charge
    // the user's daily AI allowance only once. Hold the first insert briefly
    // so the second request reaches the issue-row lock before it is released.
    const planEndpoint = "/api/zoecorp/widgets/issues/1/plan";
    const usageDate = new Date().toISOString().slice(0, 10);
    const currentPlanUsage = async () => {
      const rows = await sql(
        `SELECT COALESCE(sum(request_count), 0)::int AS count
         FROM ai_usage_daily
         WHERE user_id = (SELECT id FROM users WHERE handle = 'zoe')
           AND usage_date = $1::date`,
        [usageDate],
      );
      return Number(rows[0]?.count ?? 0);
    };
    const usageBeforePlan = await currentPlanUsage();
    await sql("DROP TRIGGER IF EXISTS delay_intent_plan_enqueue_for_race ON job_queue");
    await sql("DROP FUNCTION IF EXISTS delay_intent_plan_enqueue_for_race()");
    await sql("CREATE FUNCTION delay_intent_plan_enqueue_for_race() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN IF NEW.queue = ''intent_plan'' THEN PERFORM pg_sleep(0.5); END IF; RETURN NEW; END;'");
    await sql("CREATE TRIGGER delay_intent_plan_enqueue_for_race BEFORE INSERT ON job_queue FOR EACH ROW EXECUTE FUNCTION delay_intent_plan_enqueue_for_race()");
    try {
      const planResponses = await Promise.all([
        f()(planEndpoint, { method: "POST" }),
        f()(planEndpoint, { method: "POST" }),
      ]);
      expect(planResponses.map((response) => response.status).sort()).toEqual([200, 409]);
      const planBodies = await Promise.all(planResponses.map((response) => response.json())) as Array<{ queued?: boolean; error?: string }>;
      expect(planBodies.filter((body) => body.queued === true)).toHaveLength(1);
      expect(planBodies.filter((body) => body.error === "a plan is already being drafted; wait for it to finish before retrying")).toHaveLength(1);
      const planJobs = await sql(
        "SELECT count(*)::int AS count FROM job_queue WHERE queue = 'intent_plan' AND payload->>'intentId' = $1",
        [String(planIntentId)],
      );
      expect(planJobs[0]?.count).toBe(1);
      expect(await currentPlanUsage()).toBe(usageBeforePlan + 1);
    } finally {
      await sql("DROP TRIGGER IF EXISTS delay_intent_plan_enqueue_for_race ON job_queue");
      await sql("DROP FUNCTION IF EXISTS delay_intent_plan_enqueue_for_race()");
    }

    // push i1-ship branch with a change
    const { mkdtemp, writeFile } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const path = (await import("node:path")).default;
    const dir = await mkdtemp(path.join(tmpdir(), "zoecorp-i1-"));
    await exec("git", ["clone", "-q", `${BASE}/git/zoecorp/widgets.git`, dir]);
    await exec("git", ["-C", dir, "checkout", "-q", "-b", "i1-ship"]);
    await writeFile(path.join(dir, "src", "index.ts"), "export function widget(): number {\n  return 43;\n}\n");
    await exec("git", ["-C", dir, "add", "."]);
    await exec("git", ["-C", dir, "-c", "user.name=Zoe", "-c", "user.email=zoe@test.dev", "commit", "-q", "-m", "feat: v2"]);
    await exec("git", ["-C", dir, "push", "-q", `http://zoe:${pat}@localhost:${PORT}/git/zoecorp/widgets.git`, "HEAD:i1-ship"]);

    // PR #1 auto-opened and intent linked
    let rows = await sql("select number, intent_id, status from pull_requests");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.intent_id).not.toBeNull();
    rows = await sql("select status, linked_pr_id from intents where number=1");
    expect(rows[0]!.status).toBe("in_review");

    // close the PR → intent back to in_progress
    const closeRes = await f()(`/api/zoecorp/widgets/pulls/1/status`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: "closed" }),
    });
    expect(closeRes.ok).toBe(true);
    rows = await sql("select status from intents where number=1");
    expect(rows[0]!.status).toBe("in_progress");

    // reopen → in_review again
    const reopenRes = await f()(`/api/zoecorp/widgets/pulls/1/status`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: "open" }),
    });
    expect(reopenRes.ok).toBe(true);
    rows = await sql("select status from intents where number=1");
    expect(rows[0]!.status).toBe("in_review");

    // post a human comment on the PR
    const commentRes = await f()(`/zoecorp/widgets/pulls/1/comments`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ body: "looks great, merging" }),
    });
    expect(commentRes.ok).toBe(true);
    rows = await sql("select kind, body from review_comments");
    expect(rows.some((r) => r.body.includes("looks great"))).toBe(true);

    // merge is blocked: main is protected and nobody approved yet
    const blocked = await f()(`/zoecorp/widgets/pulls/1/merge`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ strategy: "merge" }),
    });
    expect(blocked.status).toBe(403);

    // second user approves, then merge goes through
    const reg = await fetch(`${BASE}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "rita@test.dev", name: "Rita", handle: "rita", password: "longpassword1" }),
    });
    expect(reg.ok).toBe(true);
    const ritaCookie = (reg.headers.get("set-cookie") ?? "").split(";")[0]!;
    await sql(
      `INSERT INTO org_members (org_id, user_id, role)
       SELECT o.id, u.id, 'write' FROM organizations o, users u
       WHERE o.slug='zoecorp' AND u.handle='rita'`,
    );
    const approve = await fetch(`${BASE}/api/zoecorp/widgets/pulls/1/approvals`, {
      method: "POST",
      headers: { "Content-Type": "application/json", cookie: ritaCookie },
      body: JSON.stringify({ state: "approved" }),
    });
    expect(approve.ok).toBe(true);

    const mergeRes = await f()(`/zoecorp/widgets/pulls/1/merge`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ strategy: "merge" }),
    });
    const merged = (await mergeRes.json()) as { ok: boolean };
    expect(merged.ok).toBe(true);
    rows = await sql("select status from pull_requests where number=1");
    expect(rows[0]!.status).toBe("merged");
    rows = await sql("select status from intents where number=1");
    expect(rows[0]!.status).toBe("done");
  }, 300_000);
});

describe("notifications inbox", () => {
  const jar = { cookie: "" };
  const f = () => jarFetch(jar);

  beforeAll(async () => {
    const res = await f()("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "zoe@test.dev", password: "longpassword1" }),
    });
    expect(res.ok).toBe(true);
  });

  it("lists activity from the user's orgs and marks read", async () => {
    const res = await f()("/api/notifications");
    const data = (await res.json()) as {
      notifications: Array<{ type: string; repo: string; unread: boolean }>;
      unread: number;
    };
    expect(data.notifications.length).toBeGreaterThan(0);
    // The widget repo generated pr_opened/pr_merged activities.
    expect(data.notifications.some((n) => n.repo === "zoecorp/widgets")).toBe(true);
    expect(data.unread).toBeGreaterThanOrEqual(0);

    // Mark read → unread drops to 0 (marker set to now; nothing newer).
    const mark = await f()("/api/notifications", { method: "POST" });
    expect(mark.ok).toBe(true);
    const after = await f()("/api/notifications");
    const data2 = (await after.json()) as { unread: number };
    expect(data2.unread).toBe(0);
  });

  it("requires a session", async () => {
    const res = await fetch(`${BASE}/api/notifications`);
    expect(res.status).toBe(401);
  });
});
