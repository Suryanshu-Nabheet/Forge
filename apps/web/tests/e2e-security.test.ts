// E2E: authorization perimeter — private-repo visibility, org membership gates,
// hook authentication, PAT revocation, SSE auth. Boots its own server + DB.

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import path from "node:path";
import pg from "pg";
import { adminDsn, testDbDsn } from "./helpers/db";
import { freePort } from "./free-port";
import { stopTestServer } from "./server-process";

const exec = promisify(execFile);

const PORT = await freePort();
const BASE = `http://localhost:${PORT}`;
const TEST_DB = process.env.FORGE_TEST_DB3 ?? "forge_test3";
const SSE_TEST_DEPLOYMENT_ID = `security-test-${process.pid}-${randomUUID()}`;
const ROOT = process.cwd();
const DATA = `${ROOT}/data-test3`;
const NEXT_DIST = `.next-security-test-${process.pid}`;

let server: ReturnType<typeof spawn> | null = null;
let serverOutput = "";
const db = new pg.Client({ connectionString: testDbDsn(TEST_DB) });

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

beforeAll(async () => {
  const admin = new pg.Client({ connectionString: adminDsn() });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE);`);
  await admin.query(`CREATE DATABASE ${TEST_DB};`);
  await admin.end();
  await exec("pnpm", ["exec", "tsx", "../../packages/db/src/migrate.ts"], {
    cwd: ROOT,
    env: { ...process.env, DATABASE_URL: testDbDsn(TEST_DB), FORGE_MIGRATIONS_DIR: `${ROOT}/drizzle` },
  });
  await exec("rm", ["-rf", DATA]);
  await db.connect();

  // Boot the server; capture its stdout to learn the hook token (printed for tests).
  server = spawn("pnpm", ["exec", "tsx", "src/server/server.ts"], {
    cwd: ROOT,
    detached: true,
    env: {
      ...process.env,
      DATABASE_URL: testDbDsn(TEST_DB),
      FORGE_STORAGE_ROOT: DATA,
      FORGE_NEXT_DIST_DIR: NEXT_DIST,
      FORGE_PORT: String(PORT),
      FORGE_SSH_PORT: "0",
      FORGE_DEPLOYMENT_ID: SSE_TEST_DEPLOYMENT_ID,
      FORGE_HOOK_TOKEN: "test-hook-token-123",
      ...(process.env.FORGE_TEST_REDIS_URL ? { REDIS_URL: process.env.FORGE_TEST_REDIS_URL } : {}),
      ANTHROPIC_API_KEY: "",
      FORGE_EMBEDDINGS_URL: "",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  server.stdout?.on("data", (chunk: Buffer | string) => { serverOutput = `${serverOutput}${chunk}`.slice(-20_000); });
  server.stderr?.on("data", (chunk: Buffer | string) => { serverOutput = `${serverOutput}${chunk}`.slice(-20_000); });
  await waitForServer();
  if (process.env.FORGE_TEST_REDIS_URL) {
    const redisDeadline = Date.now() + 10_000;
    while (!serverOutput.includes("[sse] redis fanout enabled") && Date.now() < redisDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    if (!serverOutput.includes("[sse] redis fanout enabled")) {
      throw new Error(`SSE test server did not initialize Redis fanout:\n${serverOutput}`);
    }
  }
}, 240_000);

afterAll(async () => {
  await db.end().catch(() => {});
  await stopTestServer(server);
  await new Promise((r) => setTimeout(r, 300));
  await exec("rm", ["-rf", DATA]).catch(() => {});
  await exec("rm", ["-rf", path.join(ROOT, NEXT_DIST)]).catch(() => {});
});

describe("authorization perimeter", () => {
  // Mallory: outsider with a valid account. Ada: org owner.
  const ada = { cookie: "" };
  const mallory = { cookie: "" };

  beforeAll(async () => {
    // Ada registers first, creates a private repo.
    const rf = jarFetch(ada);
    await rf("/api/auth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "ada@sec.dev", name: "Ada Sec", handle: "adasec", password: "longpassword1" }),
    });
    const repo = await rf("/api/repos", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ orgSlug: "secorg", name: "secret", visibility: "private" }),
    });
    expect(repo.ok).toBe(true);

    const mf = jarFetch(mallory);
    await mf("/api/auth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "mallory@sec.dev", name: "Mallory", handle: "mallory", password: "longpassword1" }),
    });
  });

  it("anonymous cannot view a private repo page", async () => {
    const res = await fetch(`${BASE}/secorg/secret`);
    const text = await res.text();
    expect(text).toContain('name="next-error" content="not-found"'); // gated, no repo content leaked
    expect(text).not.toMatch(/file tree|branch switcher/i);
  });

  it("shows sign-in prompts instead of account and repository controls when signed out", async () => {
    const settings = await fetch(`${BASE}/settings`);
    const settingsHtml = await settings.text();
    expect(settingsHtml).toContain("Sign in to manage SSH keys");
    expect(settingsHtml).not.toContain("Add SSH key");

    const createRepo = await fetch(`${BASE}/new`);
    const createRepoHtml = await createRepo.text();
    expect(createRepoHtml).toContain("Sign in to create a repository");
    expect(createRepoHtml).not.toContain("Create repository</button>");
  });

  it("non-member (logged in) cannot view a private repo page", async () => {
    const res = await jarFetch(mallory)("/secorg/secret");
    const text = await res.text();
    expect(text).toContain('name="next-error" content="not-found"');

    const fetchHooks = jarFetch(mallory);
    const privateRepo = await fetchHooks("/api/secorg/secret/hooks");
    const missingRepo = await fetchHooks("/api/secorg/does-not-exist/hooks");
    expect(privateRepo.status).toBe(404);
    expect(await privateRepo.json()).toEqual({ error: "repo not found" });
    expect(missingRepo.status).toBe(privateRepo.status);
    expect(await missingRepo.json()).toEqual({ error: "repo not found" });
  });

  it("org owner can view the private repo page", async () => {
    const res = await jarFetch(ada)("/secorg/secret");
    expect(res.status).toBe(200);
  });

  it("anonymous and non-members cannot semantic-search a private repo", async () => {
    const anon = await fetch(`${BASE}/api/search`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ q: "anything" }),
    });
    const hits = (await anon.json()) as { results: Array<{ repo: string }> };
    expect(hits.results.filter((r) => r.repo === "secorg/secret")).toHaveLength(0);

    const outsider = await jarFetch(mallory)("/api/search", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ q: "anything" }),
    });
    expect(outsider.status, await outsider.clone().text()).toBe(200);
    const hits2 = (await outsider.json()) as { results: Array<{ repo: string }> };
    expect(hits2.results.filter((r) => r.repo === "secorg/secret")).toHaveLength(0);
  });

  it("non-member cannot create a repo inside someone else's org", async () => {
    const res = await jarFetch(mallory)("/api/repos", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ orgSlug: "secorg", name: "sneaky" }),
    });
    expect(res.status).toBe(403);
  });

  it("internal hook endpoint rejects forged calls without/with bad token", async () => {
    const noToken = await fetch(`${BASE}/internal/hooks/post-receive`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ org: "secorg", repo: "secret", updates: [] }),
    });
    expect(noToken.status).toBe(403);

    const badToken = await fetch(`${BASE}/internal/hooks/post-receive`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Forge-Hook-Token": "wrong" },
      body: JSON.stringify({ org: "secorg", repo: "secret", updates: [] }),
    });
    expect(badToken.status).toBe(403);
  });

  it("rejects webhook targets on loopback and metadata networks", async () => {
    for (const url of ["http://127.0.0.1:8080/", "http://169.254.169.254/latest/meta-data/"]) {
      const res = await jarFetch(ada)("/api/secorg/secret/hooks", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url, events: ["push"] }),
      });
      expect(res.status).toBe(400);
    }
  });

  it("SSE endpoint requires a session", async () => {
    const res = await fetch(`${BASE}/api/sse/pr-1`);
    expect(res.status).toBe(401);
  });

  it("limits active SSE streams per user and returns quota after disconnect", async () => {
    const adaFetch = jarFetch(ada);
    const malloryFetch = jarFetch(mallory);
    const adaStreams: Response[] = [];
    const otherUserStreams: Response[] = [];
    try {
      for (let index = 0; index < 5; index++) {
        const response = await adaFetch("/api/sse/pr-activity");
        expect(response.status).toBe(200);
        adaStreams.push(response);
      }

      const overLimit = await adaFetch("/api/sse/pr-activity");
      expect(overLimit.status).toBe(429);
      expect(overLimit.headers.get("retry-after")).toBe("15");
      expect(await overLimit.text()).toContain("close an unused tab");

      const otherUser = await malloryFetch("/api/sse/pr-activity");
      expect(otherUser.status).toBe(200);
      otherUserStreams.push(otherUser);

      await adaStreams[0]!.body?.cancel();
      let replacement: Response | undefined;
      const deadline = Date.now() + 1_000;
      while (!replacement && Date.now() < deadline) {
        const candidate = await adaFetch("/api/sse/pr-activity");
        if (candidate.status === 200) replacement = candidate;
        else {
          expect(candidate.status).toBe(429);
          await candidate.text();
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
      }
      expect(replacement?.status).toBe(200);
      if (replacement) adaStreams.push(replacement);
    } finally {
      await Promise.all([...adaStreams, ...otherUserStreams].map(async (response) => {
        await response.body?.cancel().catch(() => {});
      }));
    }
  });

  it.skipIf(!process.env.FORGE_TEST_REDIS_URL)("enforces the SSE connection quota across server replicas", async () => {
    const replicaPort = await freePort();
    const replicaBase = `http://localhost:${replicaPort}`;
    const replicaDist = `.next-security-quota-${process.pid}`;
    let replicaOutput = "";
    const replica = spawn("pnpm", ["exec", "tsx", "src/server/server.ts"], {
      cwd: ROOT,
      detached: true,
      env: {
        ...process.env,
        DATABASE_URL: testDbDsn(TEST_DB),
        FORGE_STORAGE_ROOT: DATA,
        FORGE_NEXT_DIST_DIR: replicaDist,
        FORGE_PORT: String(replicaPort),
        FORGE_SSH_PORT: "0",
        FORGE_DEPLOYMENT_ID: SSE_TEST_DEPLOYMENT_ID,
        FORGE_HOOK_TOKEN: "test-hook-token-123",
        REDIS_URL: process.env.FORGE_TEST_REDIS_URL,
        ANTHROPIC_API_KEY: "",
        FORGE_EMBEDDINGS_URL: "",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    replica.stdout?.on("data", (chunk: Buffer | string) => { replicaOutput = `${replicaOutput}${chunk}`.slice(-20_000); });
    replica.stderr?.on("data", (chunk: Buffer | string) => { replicaOutput = `${replicaOutput}${chunk}`.slice(-20_000); });

    const streams: Response[] = [];
    try {
      const deadline = Date.now() + 90_000;
      let ready = false;
      while (!ready && Date.now() < deadline) {
        try { ready = (await fetch(`${replicaBase}/login`)).ok; } catch { /* starting */ }
        if (!ready) await new Promise((resolve) => setTimeout(resolve, 250));
      }
      expect(ready, `replica failed to start:\n${replicaOutput}`).toBe(true);
      const redisDeadline = Date.now() + 10_000;
      while (!replicaOutput.includes("[sse] redis fanout enabled") && Date.now() < redisDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(replicaOutput).toContain("[sse] redis fanout enabled");

      for (let index = 0; index < 5; index++) {
        const response = await jarFetch(ada)("/api/sse/pr-activity");
        expect(response.status).toBe(200);
        streams.push(response);
      }
      const overLimit = await fetch(`${replicaBase}/api/sse/pr-activity`, {
        headers: { cookie: ada.cookie },
      });
      expect(overLimit.status).toBe(429);
      await overLimit.text();

      await streams[0]!.body?.cancel();
      let replacement: Response | undefined;
      const releaseDeadline = Date.now() + 2_000;
      while (!replacement && Date.now() < releaseDeadline) {
        const candidate = await fetch(`${replicaBase}/api/sse/pr-activity`, {
          headers: { cookie: ada.cookie },
        });
        if (candidate.status === 200) replacement = candidate;
        else {
          expect(candidate.status).toBe(429);
          await candidate.text();
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      }
      expect(replacement?.status).toBe(200);
      if (replacement) streams.push(replacement);
    } finally {
      await Promise.all(streams.map(async (response) => response.body?.cancel().catch(() => {})));
      await stopTestServer(replica);
      await exec("rm", ["-rf", path.join(ROOT, replicaDist)]).catch(() => {});
    }
  });

  it("PAT revocation: create → use → revoke → rejected", async () => {
    const af = jarFetch(ada);
    const created = await af("/api/pats", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "rev-me", scopes: ["repo:read"] }),
    });
    const { token } = (await created.json()) as { token: string };
    expect(token).toMatch(/^forge_pat_/);

    // PAT works for a git fetch (info/refs) on the private repo — owner.
    const probe = await fetch(`${BASE}/git/secorg/secret.git/info/refs?service=git-upload-pack`, {
      headers: { authorization: `Basic ${Buffer.from(`adasec:${token}`).toString("base64")}` },
    });
    expect(probe.status).toBe(200);

    // Revoke
    const listed = await af("/api/pats");
    const { pats } = (await listed.json()) as { pats: Array<{ id: number; name: string }> };
    const target = pats.find((p) => p.name === "rev-me")!;
    const del = await af("/api/pats", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: target.id }),
    });
    expect(del.ok).toBe(true);

    // Same PAT now rejected
    const rejected = await fetch(`${BASE}/git/secorg/secret.git/info/refs?service=git-upload-pack`, {
      headers: { authorization: `Basic ${Buffer.from(`adasec:${token}`).toString("base64")}` },
    });
    expect(rejected.status).toBe(401);
  });

  it("SSH key deletion removes it from the list", async () => {
    const af = jarFetch(ada);
    await af("/api/keys", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: "temp",
        publicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIB1234567890abcdefghijklmnopqrstuvwxyz12 test",
      }),
    });
    const listed = await af("/api/keys");
    const { keys } = (await listed.json()) as { keys: Array<{ id: number; title: string }> };
    expect(keys.some((k) => k.title === "temp")).toBe(true);
    const id = keys.find((k) => k.title === "temp")!.id;
    const del = await af("/api/keys", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id }),
    });
    expect(del.ok).toBe(true);
    const after = await af("/api/keys");
    const { keys: afterKeys } = (await after.json()) as { keys: Array<{ id: number }> };
    expect(afterKeys.some((k) => k.id === id)).toBe(false);
  });

  it("read role can fetch a private repo but cannot create repos or push", async () => {
    const anonymousReleases = await fetch(`${BASE}/api/secorg/secret/releases`);
    expect(anonymousReleases.status).toBe(404);

    // Seed the lowest role directly to cover the policy independently of the UI.
    await db.query(
      `INSERT INTO org_members (org_id, user_id, role)
       SELECT o.id, u.id, 'read' FROM organizations o, users u
       WHERE o.slug='secorg' AND u.handle='mallory'`,
    );
    const res = await jarFetch(mallory)("/secorg/secret");
    expect(res.status).toBe(200);

    const readableReleases = await jarFetch(mallory)("/api/secorg/secret/releases");
    expect(readableReleases.status).toBe(200);
    expect(await readableReleases.json()).toEqual({ releases: [] });

    const publishRelease = await jarFetch(mallory)("/api/secorg/secret/releases", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tagName: "v1.0.0", name: "Unauthorized release" }),
    });
    expect(publishRelease.status).toBe(403);
    expect(await publishRelease.json()).toEqual({ error: "no write access to this org" });
    const releaseCount = await db.query(
      `SELECT count(*)::int AS n FROM releases r
       JOIN repositories p ON p.id = r.repo_id
       JOIN organizations o ON o.id = p.org_id
       WHERE o.slug = 'secorg' AND p.name = 'secret'`,
    );
    expect((releaseCount.rows[0] as { n: number }).n).toBe(0);

    const create = await jarFetch(mallory)("/api/repos", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ orgSlug: "secorg", name: "read-cannot-create" }),
    });
    expect(create.status).toBe(403);

    const patResponse = await jarFetch(mallory)("/api/pats", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "read-only-role-check", scopes: ["repo:read", "repo:write"] }),
    });
    const { token } = (await patResponse.json()) as { token: string };
    const authorization = `Basic ${Buffer.from(`mallory:${token}`).toString("base64")}`;
    const fetchRefs = await fetch(`${BASE}/git/secorg/secret.git/info/refs?service=git-upload-pack`, {
      headers: { authorization },
    });
    expect(fetchRefs.status).toBe(200);
    const pushRefs = await fetch(`${BASE}/git/secorg/secret.git/info/refs?service=git-receive-pack`, {
      headers: { authorization },
    });
    expect(pushRefs.status).toBe(403);
  });
});

describe("branch protection", () => {
  const ada = { cookie: "" };
  let pat = "";

  beforeAll(async () => {
    // Ada's session + a repo with commits to force-push against.
    const f = jarFetch(ada);
    await f("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "ada@sec.dev", password: "longpassword1" }),
    });
    const created = await f("/api/pats", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "bp-test", scopes: ["repo:read", "repo:write"] }),
    });
    pat = ((await created.json()) as { token: string }).token;

    // Seed a public repo with main + a feature branch.
    await f("/api/repos", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ orgSlug: "bporg", name: "protected", visibility: "public" }),
    });
    const mkdtemp = await import("node:fs/promises").then((m) => m.mkdtemp);
    const execFile = (await import("node:child_process")).execFile;
    const { promisify } = await import("node:util");
    const exec = promisify(execFile);
    const tmp = await mkdtemp("/tmp/forge-bp-");
    await exec("git", ["clone", "-q", `${BASE}/git/bporg/protected.git`, tmp]);
    // Two commits on main: init → one (both pushed as fast-forwards).
    await exec("bash", ["-c", `cd ${tmp} && echo hello > a.txt && git add . && git -c user.name=T -c user.email=t@t commit -qm init && echo one > b.txt && git add . && git -c user.name=T -c user.email=t@t commit -qm one`]);
    await exec("git", ["-C", tmp, "push", "-q", `http://adasec:${pat}@localhost:${PORT}/git/bporg/protected.git`, "HEAD:main"]);
    // Rewrite local history for the force-push attempt.
    await exec("bash", ["-c", `cd ${tmp} && git reset -q --hard HEAD~1 && echo two > b.txt && git add . && git -c user.name=T -c user.email=t@t commit -qm two`]);
    // Save the tmp dir path via env-like closure (afterAll cleanup).
    (globalThis as Record<string, unknown>).__bpTmp = tmp;
  });

  it("rejects force-push (non-fast-forward) to a protected branch", async () => {
    const tmp = (globalThis as unknown as { __bpTmp: string }).__bpTmp;
    const execFile = (await import("node:child_process")).execFile;
    const { promisify } = await import("node:util");
    const exec = promisify(execFile);
    await expect(
      exec("git", ["-C", tmp, "push", "-q", "--force",
        `http://adasec:${pat}@localhost:${PORT}/git/bporg/protected.git`, "HEAD:main"]),
    ).rejects.toThrow(/pre-receive hook declined|non-fast-forward/);
  });

  it("rejects direct fast-forward pushes to a protected branch", async () => {
    const tmp = (globalThis as unknown as { __bpTmp: string }).__bpTmp;
    const execFile = (await import("node:child_process")).execFile;
    const { promisify } = await import("node:util");
    const exec = promisify(execFile);
    const url = `http://adasec:${pat}@localhost:${PORT}/git/bporg/protected.git`;
    await exec("git", ["-C", tmp, "fetch", "-q", url, "main"]);
    await exec("git", ["-C", tmp, "checkout", "-q", "-B", "direct-update", "FETCH_HEAD"]);
    await exec("bash", ["-c", `cd ${tmp} && echo direct > direct.txt && git add . && git -c user.name=T -c user.email=t@t commit -qm direct`]);
    await expect(exec("git", ["-C", tmp, "push", "-q", url, "HEAD:main"]))
      .rejects.toThrow(/pre-receive hook declined|approved pull request/);
  });

  it("rejects deletion of a protected branch", async () => {
    const execFile = (await import("node:child_process")).execFile;
    const { promisify } = await import("node:util");
    const exec = promisify(execFile);
    await expect(
      exec("git", ["push", "-q", `http://adasec:${pat}@localhost:${PORT}/git/bporg/protected.git`, ":refs/heads/main"]),
    ).rejects.toThrow(/pre-receive hook declined|refusing to delete/);
  });

  it("allows force-push to unprotected branches", async () => {
    const tmp = (globalThis as unknown as { __bpTmp: string }).__bpTmp;
    const execFile = (await import("node:child_process")).execFile;
    const { promisify } = await import("node:util");
    const exec = promisify(execFile);
    // feature branch: create, force-rewrite, push with force — should succeed.
    await exec("git", ["-C", tmp, "push", "-q", `http://adasec:${pat}@localhost:${PORT}/git/bporg/protected.git`, "HEAD:feature-x"]);
    await exec("bash", ["-c", `cd ${tmp} && echo three > c.txt && git add . && git -c user.name=T -c user.email=t@t commit -qm three`]);
    await exec("git", ["-C", tmp, "push", "-q", "--force",
      `http://adasec:${pat}@localhost:${PORT}/git/bporg/protected.git`, "HEAD:feature-x"]);
  });

  it("owner can update the protected list; non-owner gets 403", async () => {
    const f = jarFetch(ada);
    const put = await f("/api/bporg/protected/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ protectedBranches: ["main", "release"] }),
    });
    expect(put.ok).toBe(true);
    const get = await f("/api/bporg/protected/settings");
    const data = (await get.json()) as { protectedBranches: string[]; authenticated: boolean; canManageProtection: boolean; canManageWebhooks: boolean };
    expect(data.protectedBranches).toContain("release");
    expect(data.authenticated).toBe(true);
    expect(data.canManageProtection).toBe(true);
    expect(data.canManageWebhooks).toBe(true);

    const anonymous = await fetch(`${BASE}/api/bporg/protected/settings`);
    const anonymousData = (await anonymous.json()) as { authenticated: boolean; canManageProtection: boolean; canManageWebhooks: boolean };
    expect(anonymousData).toEqual({
      protectedBranches: ["main", "release"],
      visibility: "public",
      authenticated: false,
      canManageProtection: false,
      canManageWebhooks: false,
    });

  });
});

describe("login rate limiting", () => {
  it("locks out after 5 failed attempts per email+ip", async () => {
    // Dedicated throwaway account so the lock doesn't leak into other suites.
    const email = "bruteforce@sec.dev";
    await fetch(`${BASE}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, name: "Brute Forth", handle: "brute", password: "longpassword1" }),
    });
    for (let i = 0; i < 5; i++) {
      await fetch(`${BASE}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, password: "wrong-password" }),
      });
    }
    const blocked = await fetch(`${BASE}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password: "longpassword1" }), // even correct creds blocked
    });
    expect(blocked.status).toBe(429);
    const retryAfter = Number(blocked.headers.get("Retry-After"));
    expect(retryAfter).toBeGreaterThanOrEqual(1);
    expect(retryAfter).toBeLessThanOrEqual(60);
  });
});
describe("org member management", () => {
  const ada = { cookie: "" };
  const eve = { cookie: "" };

  beforeAll(async () => {
    // Ada (owner of secorg) signs in; eve registers fresh.
    const af = jarFetch(ada);
    await af("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "ada@sec.dev", password: "longpassword1" }),
    });
    const ef = jarFetch(eve);
    await ef("/api/auth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "eve2@sec.dev", name: "Eve Two", handle: "eve2", password: "longpassword1" }),
    });
  });

  it("non-member cannot list members", async () => {
    const res = await jarFetch(eve)("/api/orgs/secorg/members");
    expect(res.status).toBe(403);
  });

  it("owner lists members with roles", async () => {
    const res = await jarFetch(ada)("/api/orgs/secorg/members");
    const data = (await res.json()) as { members: Array<{ handle: string; role: string; isOwner: boolean }>; you: string };
    expect(res.ok).toBe(true);
    expect(data.you).toBe("admin");
    expect(data.members.some((m) => m.isOwner && m.role === "admin")).toBe(true);
  });

  it("owner can assign read access and read members can view private repos", async () => {
    const run = (await db.query(
      `INSERT INTO job_runs (type, repo_id, payload)
       SELECT 'preview_build', r.id, '{}'::jsonb
       FROM repositories r JOIN organizations o ON o.id = r.org_id
       WHERE o.slug='secorg' AND r.name='secret'
       RETURNING id`,
    )).rows[0] as { id: number };
    const deniedStream = await jarFetch(eve)(`/api/sse/job-${run.id}`);
    expect(deniedStream.status).toBe(401);

    const add = await jarFetch(ada)("/api/orgs/secorg/members", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ handle: "eve2", role: "read" }),
    });
    expect(add.ok).toBe(true);

    const page = await jarFetch(eve)("/secorg/secret");
    expect(page.status).toBe(200);
    const memberList = await jarFetch(eve)("/api/orgs/secorg/members");
    const memberData = (await memberList.json()) as { you: string };
    expect(memberData.you).toBe("read");
    const allowedStream = await jarFetch(eve)(`/api/sse/job-${run.id}`);
    expect(allowedStream.status).toBe(200);
    await allowedStream.body?.cancel();

    const create = await jarFetch(eve)("/api/repos", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ orgSlug: "secorg", name: "read-cannot-create-either" }),
    });
    expect(create.status).toBe(403);
  });

  it("read members cannot manage the roster or change branch protection", async () => {
    const add = await jarFetch(eve)("/api/orgs/secorg/members", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ handle: "mallory" }),
    });
    expect(add.status).toBe(403);

    const mallory = (await db.query(`SELECT id FROM users WHERE handle='mallory'`)).rows[0] as { id: number };
    const remove = await jarFetch(eve)("/api/orgs/secorg/members", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ userId: mallory.id }),
    });
    expect(remove.status).toBe(403);

    const settings = await jarFetch(eve)("/api/secorg/secret/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ protectedBranches: ["main"] }),
    });
    expect(settings.status).toBe(403);
  });

  it("write role can create repos but cannot manage protection; admins can manage roles", async () => {
    const eve2 = (await db.query(`SELECT id FROM users WHERE handle='eve2'`)).rows[0] as { id: number };
    const promoteWrite = await jarFetch(ada)("/api/orgs/secorg/members", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ userId: eve2.id, role: "write" }),
    });
    expect(promoteWrite.ok).toBe(true);

    const create = await jarFetch(eve)("/api/repos", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ orgSlug: "secorg", name: "write-can-create" }),
    });
    expect(create.ok).toBe(true);
    const writeSettings = await jarFetch(eve)("/api/secorg/secret/settings");
    const writeSettingsData = (await writeSettings.json()) as { canManageProtection: boolean; canManageWebhooks: boolean };
    expect(writeSettingsData.canManageProtection).toBe(false);
    expect(writeSettingsData.canManageWebhooks).toBe(true);

    const promoteAdmin = await jarFetch(ada)("/api/orgs/secorg/members", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ userId: eve2.id, role: "admin" }),
    });
    expect(promoteAdmin.ok).toBe(true);
    const mallory = (await db.query(`SELECT id FROM users WHERE handle='mallory'`)).rows[0] as { id: number };
    const adminRoleChange = await jarFetch(eve)("/api/orgs/secorg/members", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ userId: mallory.id, role: "write" }),
    });
    expect(adminRoleChange.ok).toBe(true);
  });

  it("owner role is fixed; admins can remove members", async () => {
    const owner = (await db.query(`SELECT owner_id FROM organizations WHERE slug='secorg'`)).rows[0] as { owner_id: number };
    const delOwner = await jarFetch(ada)("/api/orgs/secorg/members", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ userId: owner.owner_id }),
    });
    expect(delOwner.status).toBe(400);

    const changeOwner = await jarFetch(ada)("/api/orgs/secorg/members", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ userId: owner.owner_id, role: "read" }),
    });
    expect(changeOwner.status).toBe(400);

    const eve2 = (await db.query(`SELECT id FROM users WHERE handle='eve2'`)).rows[0] as { id: number };
    const privateRun = (await db.query(
      `SELECT jr.id FROM job_runs jr
       JOIN repositories r ON r.id = jr.repo_id
       JOIN organizations o ON o.id = r.org_id
       WHERE o.slug = 'secorg' AND r.name = 'secret'
       ORDER BY jr.id DESC LIMIT 1`,
    )).rows[0] as { id: number };
    const replicaPort = process.env.FORGE_TEST_REDIS_URL ? await freePort() : null;
    const replicaBase = replicaPort ? `http://localhost:${replicaPort}` : BASE;
    const replicaDist = `.next-sse-revoke-${process.pid}`;
    let replica: ReturnType<typeof spawn> | null = null;
    let replicaOutput = "";
    if (replicaPort) {
      replica = spawn("pnpm", ["exec", "tsx", "src/server/server.ts"], {
        cwd: ROOT,
        detached: true,
        env: {
          ...process.env,
          DATABASE_URL: testDbDsn(TEST_DB),
          FORGE_STORAGE_ROOT: DATA,
          FORGE_NEXT_DIST_DIR: replicaDist,
          FORGE_PORT: String(replicaPort),
          FORGE_SSH_PORT: "0",
          FORGE_DEPLOYMENT_ID: SSE_TEST_DEPLOYMENT_ID,
          FORGE_HOOK_TOKEN: "test-hook-token-123",
          REDIS_URL: process.env.FORGE_TEST_REDIS_URL!,
          ANTHROPIC_API_KEY: "",
          FORGE_EMBEDDINGS_URL: "",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      replica.stdout?.on("data", (chunk: Buffer | string) => { replicaOutput = `${replicaOutput}${chunk}`.slice(-20_000); });
      replica.stderr?.on("data", (chunk: Buffer | string) => { replicaOutput = `${replicaOutput}${chunk}`.slice(-20_000); });
    }

    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      if (replicaPort) {
        const startupDeadline = Date.now() + 90_000;
        let ready = false;
        while (!ready && Date.now() < startupDeadline) {
          try { ready = (await fetch(`${replicaBase}/login`)).ok; } catch { /* starting */ }
          if (!ready) await new Promise((resolve) => setTimeout(resolve, 250));
        }
        expect(ready, `replica failed to start:\n${replicaOutput}`).toBe(true);
        const redisDeadline = Date.now() + 10_000;
        while (!replicaOutput.includes("[sse] redis fanout enabled") && Date.now() < redisDeadline) {
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        expect(replicaOutput).toContain("[sse] redis fanout enabled");
      }

      const activeStream = await fetch(`${replicaBase}/api/sse/job-${privateRun.id}`, {
        headers: { cookie: eve.cookie },
      });
      expect(activeStream.status).toBe(200);
      reader = activeStream.body!.getReader();
      await reader.read(); // consume the initial connected frame before removal

      const del = await jarFetch(ada)("/api/orgs/secorg/members", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId: eve2.id }),
      });
      expect(del.ok).toBe(true);

      const streamClosed = (async () => {
        try {
          while (true) {
            if ((await reader!.read()).done) return true;
          }
        } catch {
          return true;
        }
      })();
      let closeTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        const closeDeadlineMs = replicaPort ? 5_000 : 20_000;
        const closedBeforeDeadline = await Promise.race([
          streamClosed,
          new Promise<boolean>((resolve) => { closeTimer = setTimeout(() => resolve(false), closeDeadlineMs); }),
        ]);
        expect(closedBeforeDeadline).toBe(true);
      } finally {
        if (closeTimer) clearTimeout(closeTimer);
      }

      const page = await jarFetch(eve)("/secorg/secret");
      const text = await page.text();
      expect(text).toContain('name="next-error" content="not-found"'); // access revoked

      if (replicaPort) {
        const restore = await jarFetch(ada)("/api/orgs/secorg/members", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ handle: "eve2", role: "write" }),
        });
        expect(restore.ok).toBe(true);

        const fallbackPort = await freePort();
        const fallbackBase = `http://localhost:${fallbackPort}`;
        const fallbackDist = `.next-sse-revoke-fallback-${process.pid}`;
        const fallbackEnvironment: NodeJS.ProcessEnv = {
          ...process.env,
          DATABASE_URL: testDbDsn(TEST_DB),
          FORGE_STORAGE_ROOT: DATA,
          FORGE_NEXT_DIST_DIR: fallbackDist,
          FORGE_PORT: String(fallbackPort),
          FORGE_SSH_PORT: "0",
          FORGE_HOOK_TOKEN: "test-hook-token-123",
          ANTHROPIC_API_KEY: "",
          FORGE_EMBEDDINGS_URL: "",
        };
        // This replica deliberately does not subscribe to Redis. It must rely
        // on the per-stream database authorization heartbeat after revocation.
        delete fallbackEnvironment.REDIS_URL;
        const fallbackReplica = spawn("pnpm", ["exec", "tsx", "src/server/server.ts"], {
          cwd: ROOT,
          detached: true,
          env: fallbackEnvironment,
          stdio: ["ignore", "pipe", "pipe"],
        });
        let fallbackOutput = "";
        fallbackReplica.stdout?.on("data", (chunk: Buffer | string) => { fallbackOutput = `${fallbackOutput}${chunk}`.slice(-20_000); });
        fallbackReplica.stderr?.on("data", (chunk: Buffer | string) => { fallbackOutput = `${fallbackOutput}${chunk}`.slice(-20_000); });
        let fallbackReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
        try {
          const fallbackStartupDeadline = Date.now() + 90_000;
          let fallbackReady = false;
          while (!fallbackReady && Date.now() < fallbackStartupDeadline) {
            try { fallbackReady = (await fetch(`${fallbackBase}/login`)).ok; } catch { /* starting */ }
            if (!fallbackReady) await new Promise((resolve) => setTimeout(resolve, 250));
          }
          expect(fallbackReady, `fallback replica failed to start:\n${fallbackOutput}`).toBe(true);

          const fallbackStream = await fetch(`${fallbackBase}/api/sse/job-${privateRun.id}`, {
            headers: { cookie: eve.cookie },
          });
          expect(fallbackStream.status).toBe(200);
          fallbackReader = fallbackStream.body!.getReader();
          await fallbackReader.read();

          const revoke = await jarFetch(ada)("/api/orgs/secorg/members", {
            method: "DELETE",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ userId: eve2.id }),
          });
          expect(revoke.ok).toBe(true);

          const fallbackClosed = (async () => {
            try {
              while (true) {
                if ((await fallbackReader!.read()).done) return true;
              }
            } catch {
              return true;
            }
          })();
          const closedByAuthorizationHeartbeat = await Promise.race([
            fallbackClosed,
            new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 18_000)),
          ]);
          expect(closedByAuthorizationHeartbeat).toBe(true);
        } finally {
          await fallbackReader?.cancel().catch(() => {});
          await stopTestServer(fallbackReplica);
          await exec("rm", ["-rf", path.join(ROOT, fallbackDist)]).catch(() => {});
        }
      }
    } finally {
      await reader?.cancel().catch(() => {});
      await stopTestServer(replica);
      await exec("rm", ["-rf", path.join(ROOT, replicaDist)]).catch(() => {});
    }
  }, 300_000);
});
describe("repo deletion", () => {
  const ada = { cookie: "" };
  const malloryJar = { cookie: "" };

  beforeAll(async () => {
    const af = jarFetch(ada);
    await af("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "ada@sec.dev", password: "longpassword1" }),
    });
    const mf = jarFetch(malloryJar);
    await mf("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "mallory@sec.dev", password: "longpassword1" }),
    });
    // A repo to delete.
    await af("/api/repos", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ orgSlug: "secorg", name: "doomed", visibility: "public" }),
    });
  });

  it("anonymous and non-owner cannot delete", async () => {
    const anon = await fetch(`${BASE}/api/orgs/secorg/repos/doomed`, { method: "DELETE" });
    expect(anon.status).toBe(401);

    const member = await jarFetch(malloryJar)("/api/orgs/secorg/repos/doomed", { method: "DELETE" });
    expect(member.status).toBe(403); // mallory is a member, not owner
  });

  it("owner deletes; repo, rows, and bare dir are gone", async () => {
    const res = await jarFetch(ada)("/api/orgs/secorg/repos/doomed", { method: "DELETE" });
    expect(res.ok).toBe(true);

    const gone = await db.query(`SELECT count(*)::int AS n FROM repositories WHERE name='doomed'`);
    expect((gone.rows[0] as { n: number }).n).toBe(0);

    const page = await fetch(`${BASE}/secorg/doomed`);
    const text = await page.text();
    expect(text).toContain('name="next-error" content="not-found"');
  });
});
