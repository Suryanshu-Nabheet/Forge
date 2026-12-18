// E2E: the social + transport + webhooks layer — stars/watchers/forks,
// SSH git transport, commit/compare pages, webhook delivery with HMAC.
// Boots its own server + DB, drives real git over both HTTP and SSH.

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { createServer, type Server } from "node:http";
import { createHmac, randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import pg from "pg";
import { adminDsn, testDbDsn } from "./helpers/db";
import { freePort } from "./free-port";
import { stopTestServer } from "./server-process";

const exec = promisify(execFile);

const PORT = await freePort();
const SSH_PORT = await freePort();
const HOOK_PORT = await freePort();
const BASE = `http://localhost:${PORT}`;
const TEST_DB = process.env.FORGE_TEST_DB4 ?? "forge_test4";
const ROOT = process.cwd();
const DATA = `${ROOT}/data-test4`;
const NEXT_DIST = `.next-features-test-${process.pid}`;

let server: ReturnType<typeof spawn> | null = null;
let serverOutput = "";
let adaSshPrivateKey = "";
let hookServer: Server | null = null;
const db = new pg.Client({ connectionString: testDbDsn(TEST_DB) });

interface Delivery {
  event: string | undefined;
  signature: string | undefined;
  id: string | undefined;
  body: string;
}
const deliveries: Delivery[] = [];
let pausedDelivery: { arrived: () => void; response: Promise<void>; status: number } | null = null;

function jarFetch(jar: { cookie: string }) {
  return async (p: string, init?: RequestInit) => {
    const res = await fetch(`${BASE}${p}`, {
      ...init,
      headers: { ...(init?.headers ?? {}), ...(jar.cookie ? { cookie: jar.cookie } : {}) },
    });
    const setCookie = res.headers.get("set-cookie");
    if (setCookie) jar.cookie = setCookie.split(";")[0]!;
    return res;
  };
}

/** Log an existing user in, filling the jar. */
async function login(jar: { cookie: string }, email: string): Promise<void> {
  const res = await jarFetch(jar)("/api/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password: "longpassword1" }),
  });
  expect(res.ok).toBe(true);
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

async function waitUntil(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
  if (!predicate()) throw new Error("condition was not reached before the deadline");
}

function waitForExit(child: ReturnType<typeof spawn>, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    const timer = setTimeout(() => reject(new Error("child process did not exit before the deadline")), timeoutMs);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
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

  // Local webhook receiver: records deliveries + signatures.
  hookServer = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", async () => {
      deliveries.push({
        event: req.headers["x-forge-event"] as string | undefined,
        signature: req.headers["x-forge-signature"] as string | undefined,
        id: req.headers["x-forge-delivery"] as string | undefined,
        body,
      });
      const pause = pausedDelivery;
      if (pause) {
        pause.arrived();
        await pause.response;
      }
      res.writeHead(pause?.status ?? 200);
      res.end("ok");
    });
  });
  await new Promise<void>((resolve) => hookServer!.listen(HOOK_PORT, resolve));

  server = spawn(process.execPath, ["--import", "tsx", "src/server/server.ts"], {
    cwd: ROOT,
    detached: true,
    env: {
      ...process.env,
      DATABASE_URL: testDbDsn(TEST_DB),
      FORGE_STORAGE_ROOT: DATA,
      FORGE_NEXT_DIST_DIR: NEXT_DIST,
      FORGE_PORT: String(PORT),
      FORGE_SSH_PORT: String(SSH_PORT),
      FORGE_SSH_DEBUG: "1",
      FORGE_HOOK_TOKEN: "test-hook-token-123",
      FORGE_WEBHOOK_ALLOW_PRIVATE_TARGETS: "1",
      // tests must not pick up a real key even if the machine has one
      ANTHROPIC_API_KEY: "",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const captureServerOutput = (chunk: Buffer | string) => {
    serverOutput = `${serverOutput}${chunk.toString()}`.slice(-100_000);
  };
  server.stdout?.on("data", captureServerOutput);
  server.stderr?.on("data", captureServerOutput);
  await waitForServer();
}, 300_000);

afterAll(async () => {
  await db.end().catch(() => {});
  hookServer?.close();
  await stopTestServer(server);
  await new Promise((r) => setTimeout(r, 300));
  await exec("rm", ["-rf", DATA]).catch(() => {});
  await exec("rm", ["-rf", path.join(ROOT, NEXT_DIST)]).catch(() => {});
});

describe("stars, watchers, forks", () => {
  const ada = { cookie: "" };
  const grace = { cookie: "" };
  let pat = "";

  beforeAll(async () => {
    const af = jarFetch(ada);
    await af("/api/auth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "ada@soc.dev", name: "Ada", handle: "ada", password: "longpassword1" }),
    });
    const gf = jarFetch(grace);
    await gf("/api/auth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "grace@soc.dev", name: "Grace", handle: "grace", password: "longpassword1" }),
    });
    const repo = await af("/api/repos", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ orgSlug: "socorg", name: "widget", description: "widgets" }),
    });
    expect(repo.ok).toBe(true);
    const patRes = await af("/api/pats", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "test", scopes: ["repo:read", "repo:write"] }),
    });
    pat = ((await patRes.json()) as { token: string }).token;

    // Seed the repo with a commit over HTTP so it has content.
    const work = await mkdtemp(path.join(tmpdir(), "seed-"));
    await exec("git", ["clone", `${BASE}/git/socorg/widget.git`, work]);
    await writeFile(path.join(work, "hello.txt"), "hello world\n");
    await exec("git", ["-C", work, "add", "."]);
    await exec("git", ["-C", work, "-c", "user.name=T", "-c", "user.email=t@t.dev", "commit", "-m", "seed commit"]);
    await exec("git", ["-C", work, "push", `${BASE.replace("http://", `http://ada:${pat}@`)}/git/socorg/widget.git`, "HEAD:refs/heads/main"]);
    await rm(work, { recursive: true, force: true });
  });

  it("anonymous star/watch get 401", async () => {
    const star = await fetch(`${BASE}/api/socorg/widget/star`, { method: "POST" });
    const watch = await fetch(`${BASE}/api/socorg/widget/watch`, { method: "POST" });
    expect(star.status).toBe(401);
    expect(watch.status).toBe(401);
  });

  it("star toggles and counts", async () => {
    const af = jarFetch(ada);
    const on = await (await af("/api/socorg/widget/star", { method: "POST" })).json();
    expect(on).toMatchObject({ starred: true, stars: 1 });
    const gf = jarFetch(grace);
    const on2 = await (await gf("/api/socorg/widget/star", { method: "POST" })).json();
    expect(on2).toMatchObject({ starred: true, stars: 2 });
    const off = await (await af("/api/socorg/widget/star", { method: "POST" })).json();
    expect(off).toMatchObject({ starred: false, stars: 1 });
  });

  it("watch toggles and counts", async () => {
    const gf = jarFetch(grace);
    const on = await (await gf("/api/socorg/widget/watch", { method: "POST" })).json();
    expect(on).toMatchObject({ watching: true, watchers: 1 });
    const off = await (await gf("/api/socorg/widget/watch", { method: "POST" })).json();
    expect(off).toMatchObject({ watching: false, watchers: 0 });
  });

  it("fork creates a mirror under the forker's personal org with lineage", async () => {
    const gf = jarFetch(grace);
    const fork = await gf("/api/socorg/widget/fork", { method: "POST" });
    expect(fork.ok).toBe(true);
    const data = (await fork.json()) as { orgSlug: string; name: string };
    expect(data.orgSlug).toBe("grace");
    expect(data.name).toBe("widget");

    // The fork page renders and shows the lineage.
    const page = await gf(`/grace/widget`);
    const html = await page.text();
    expect(page.status).toBe(200);
    expect(html).toContain("forked from");
    expect(html).toContain("socorg/widget");

    // The fork's bare repo exists with main present.
    const refs = await exec("git", [
      "--git-dir", path.join(DATA, "repos", "grace", "widget.git"),
      "rev-parse", "--verify", "refs/heads/main",
    ]);
    expect(refs.stdout.trim()).toHaveLength(40);

    // Fork count visible on the source page.
    const srcPage = await jarFetch(ada)("/socorg/widget");
    const srcHtml = await srcPage.text();
    expect(srcHtml).toContain("Fork");
  });

  it("cannot fork twice into a collision (name-suffixed instead)", async () => {
    const af = jarFetch(ada);
    const fork = await af("/api/socorg/widget/fork", { method: "POST" });
    const data = (await fork.json()) as { name: string };
    // ada forks socorg/widget as ada/widget; grace's fork doesn't collide.
    expect(data.name).toBe("widget");
    // A second fork by the same user collides → suffixed name.
    const fork2 = await af("/api/socorg/widget/fork", { method: "POST" });
    const data2 = (await fork2.json()) as { name: string };
    expect(data2.name).toBe("widget-2");
  });
});

describe("commit & compare pages", () => {
  const ada = { cookie: "" };
  let sha = "";
  let rootSha = "";
  let pat = "";

  beforeAll(async () => {
    // Continue from the socorg/widget repo: add a second commit on a branch.
    await login(ada, "ada@soc.dev");
    const af = jarFetch(ada);
    const patRes = await af("/api/pats", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "cmp", scopes: ["repo:read", "repo:write"] }),
    });
    pat = ((await patRes.json()) as { token: string }).token;
    expect(pat).toBeTruthy();

    const work = await mkdtemp(path.join(tmpdir(), "cmp-"));
    await exec("git", ["clone", `${BASE}/git/socorg/widget.git`, work]);
    rootSha = (await exec("git", ["-C", work, "rev-parse", "main"])).stdout.trim();
    await writeFile(path.join(work, "feature.txt"), "feature work\n");
    await exec("git", ["-C", work, "checkout", "-b", "feature-x"]);
    await exec("git", ["-C", work, "add", "."]);
    await exec("git", ["-C", work, "-c", "user.name=T", "-c", "user.email=t@t.dev", "commit", "-m", "feature commit"]);
    const out = await exec("git", ["-C", work, "rev-parse", "HEAD"]);
    sha = out.stdout.trim();
    await exec("git", ["-C", work, "push", `${BASE.replace("http://", `http://ada:${pat}@`)}/git/socorg/widget.git`, "HEAD:refs/heads/feature-x"]);
    await rm(work, { recursive: true, force: true });
  });

  it("commits list page renders with commit links", async () => {
    const res = await jarFetch(ada)("/socorg/widget/commits");
    const html = await res.text();
    expect(res.status).toBe(200);
    expect(html).toContain("seed commit");
    expect(html).toMatch(/commits\/[0-9a-f]{7,40}/);
  });

  it("commit detail page shows the diff and parent link", async () => {
    const res = await jarFetch(ada)(`/socorg/widget/commits/${sha}`);
    const html = await res.text();
    expect(res.status).toBe(200);
    expect(html).toContain("feature commit");
    expect(html).toContain("feature.txt");
    expect(html).toContain("feature work"); // diff body line
  });

  it("root commit page shows its added files", async () => {
    const res = await jarFetch(ada)(`/socorg/widget/commits/${rootSha}`);
    const html = await res.text();
    expect(res.status).toBe(200);
    expect(html).toContain("hello.txt");
    expect(html).toContain("hello world");
    expect(html).not.toContain("No changes (root commit, merge, or diff unavailable)");
  });

  it("commit page rejects invalid shas", async () => {
    const res = await jarFetch(ada)("/socorg/widget/commits/zzz-not-a-sha");
    expect(res.status).toBe(200); // page renders…
    const html = await res.text();
    expect(html).toContain("invalid commit id"); // …with the rejection message
  });

  it("compare page shows commits + diff between branches", async () => {
    const res = await jarFetch(ada)("/socorg/widget/compare?base=main&head=feature-x");
    const html = await res.text();
    expect(res.status).toBe(200);
    expect(html).toContain("will merge into");
    expect(html).toContain("feature commit");
    expect(html).toContain("feature.txt");
  });

  it("compare with identical branches renders the empty state", async () => {
    const res = await jarFetch(ada)("/socorg/widget/compare?base=main&head=main");
    const html = await res.text();
    expect(res.status).toBe(200);
    expect(html).toContain("Pick two different branches");
  });
});

describe("SSH transport", () => {
  const ada = { cookie: "" };
  let keyDir = "";

  beforeAll(async () => {
    // Upload an SSH key for ada.
    await login(ada, "ada@soc.dev");
    keyDir = await mkdtemp(path.join(tmpdir(), "sshkey-"));
    await exec("ssh-keygen", ["-t", "ed25519", "-N", "", "-f", path.join(keyDir, "id_ed25519"), "-q"]);
    adaSshPrivateKey = path.join(keyDir, "id_ed25519");
    const pub = await exec("cat", [path.join(keyDir, "id_ed25519.pub")]);
    const af = jarFetch(ada);
    const add = await af("/api/keys", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "test-key", publicKey: pub.stdout.trim() }),
    });
    expect(add.ok).toBe(true);
  });

  it("clones a public repo over SSH with the registered key", async () => {
    const work = await mkdtemp(path.join(tmpdir(), "ssh-clone-"));
    const ssh = `ssh -F /dev/null -i ${path.join(keyDir, "id_ed25519")} -p ${SSH_PORT} -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null`;
    await exec("git", ["clone", `ssh://git@localhost:${SSH_PORT}/socorg/widget.git`, work], {
      env: { ...process.env, GIT_SSH_COMMAND: ssh },
    });
    const out = await exec("git", ["-C", work, "log", "--oneline"]);
    expect(out.stdout).toContain("seed commit");
    await rm(work, { recursive: true, force: true });
  });

  it("pushes over SSH and the DB syncs through the hook chain", async () => {
    const work = await mkdtemp(path.join(tmpdir(), "ssh-push-"));
    const ssh = `ssh -F /dev/null -i ${path.join(keyDir, "id_ed25519")} -p ${SSH_PORT} -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null`;
    await exec("git", ["clone", `ssh://git@localhost:${SSH_PORT}/socorg/widget.git`, work], {
      env: { ...process.env, GIT_SSH_COMMAND: ssh },
    });
    await exec("git", ["-C", work, "checkout", "-b", "ssh-branch"]);
    await writeFile(path.join(work, "ssh.txt"), "via ssh\n");
    await exec("git", ["-C", work, "add", "."]);
    await exec("git", ["-C", work, "-c", "user.name=T", "-c", "user.email=t@t.dev", "commit", "-m", "ssh push commit"]);
    await exec("git", ["-C", work, "push", "origin", "ssh-branch"], {
      env: { ...process.env, GIT_SSH_COMMAND: ssh },
    });
    // post-receive fired: branch is in the DB.
    await new Promise((r) => setTimeout(r, 1000));
    const rows = await db.query("SELECT name FROM branches WHERE name = 'ssh-branch'");
    expect(rows.rows.length).toBe(1);
    await rm(work, { recursive: true, force: true });
  });

  it("rejects an unknown key", async () => {
    const strangerDir = await mkdtemp(path.join(tmpdir(), "stranger-"));
    await exec("ssh-keygen", ["-t", "ed25519", "-N", "", "-f", path.join(strangerDir, "id_ed25519"), "-q"]);
    const ssh = `ssh -F /dev/null -i ${path.join(strangerDir, "id_ed25519")} -p ${SSH_PORT} -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null`;
    const work = await mkdtemp(path.join(tmpdir(), "ssh-deny-"));
    await expect(exec("git", ["clone", `ssh://git@localhost:${SSH_PORT}/socorg/widget.git`, work], {
      env: { ...process.env, GIT_SSH_COMMAND: ssh },
    })).rejects.toThrow();
    await rm(work, { recursive: true, force: true }).catch(() => {});
    await rm(strangerDir, { recursive: true, force: true });
  });

  it("a non-member cannot clone; a read-role key can clone but cannot push", async () => {
    await login(ada, "ada@soc.dev");
    const af = jarFetch(ada);
    await af("/api/repos", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ orgSlug: "socorg", name: "vault", visibility: "private" }),
    });
    await login(grace0, "grace@soc.dev");
    const gf = jarFetch(grace0);
    const gk = await mkdtemp(path.join(tmpdir(), "gracekey-"));
    await exec("ssh-keygen", ["-t", "ed25519", "-N", "", "-f", path.join(gk, "id_ed25519"), "-q"]);
    const gpub = await exec("cat", [path.join(gk, "id_ed25519.pub")]);
    await gf("/api/keys", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "grace-key", publicKey: gpub.stdout.trim() }),
    });
    const ssh = `ssh -F /dev/null -i ${path.join(gk, "id_ed25519")} -p ${SSH_PORT} -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null`;
    const work = await mkdtemp(path.join(tmpdir(), "ssh-priv-"));
    await expect(exec("git", ["clone", `ssh://git@localhost:${SSH_PORT}/socorg/vault.git`, work], {
      env: { ...process.env, GIT_SSH_COMMAND: ssh },
    })).rejects.toThrow();
    await rm(work, { recursive: true, force: true }).catch(() => {});

    await db.query(
      `INSERT INTO org_members (org_id, user_id, role)
       SELECT o.id, u.id, 'read' FROM organizations o, users u
       WHERE o.slug='socorg' AND u.handle='grace'
       ON CONFLICT (org_id, user_id) DO UPDATE SET role='read'`,
    );
    const readWork = await mkdtemp(path.join(tmpdir(), "ssh-read-role-"));
    await exec("git", ["clone", `ssh://git@localhost:${SSH_PORT}/socorg/vault.git`, readWork], {
      env: { ...process.env, GIT_SSH_COMMAND: ssh },
    });
    await writeFile(path.join(readWork, "read.txt"), "read role cannot push\n");
    await exec("git", ["-C", readWork, "add", "."]);
    await exec("git", ["-C", readWork, "-c", "user.name=Grace", "-c", "user.email=grace@soc.dev", "commit", "-m", "read-role push attempt"]);
    await expect(exec("git", ["-C", readWork, "push", "origin", "HEAD:read-role-branch"], {
      env: { ...process.env, GIT_SSH_COMMAND: ssh },
    })).rejects.toThrow();
    await rm(readWork, { recursive: true, force: true }).catch(() => {});

    // Existing credentials are authorized against current repository state on
    // every operation, not the visibility captured when the key or PAT was made.
    await db.query(`DELETE FROM org_members WHERE org_id = (SELECT id FROM organizations WHERE slug='socorg') AND user_id = (SELECT id FROM users WHERE handle='grace')`);
    const patResponse = await gf("/api/pats", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "visibility-change", scopes: ["repo:read", "repo:write"] }),
    });
    expect(patResponse.ok).toBe(true);
    const { token } = await patResponse.json() as { token: string };
    const authorization = `Basic ${Buffer.from(`grace:${token}`).toString("base64")}`;
    const gitRefsUrl = `${BASE}/git/socorg/widget.git/info/refs`;
    const httpFetchBefore = await fetch(`${gitRefsUrl}?service=git-upload-pack`, { headers: { authorization } });
    expect(httpFetchBefore.status).toBe(200);
    const httpPushBefore = await fetch(`${gitRefsUrl}?service=git-receive-pack`, { headers: { authorization } });
    expect(httpPushBefore.status).toBe(403);
    await exec("git", ["ls-remote", `ssh://git@localhost:${SSH_PORT}/socorg/widget.git`], {
      env: { ...process.env, GIT_SSH_COMMAND: ssh },
    });

    const pushWork = await mkdtemp(path.join(tmpdir(), "ssh-visibility-change-"));
    try {
      await exec("git", ["clone", `ssh://git@localhost:${SSH_PORT}/socorg/widget.git`, pushWork], {
        env: { ...process.env, GIT_SSH_COMMAND: ssh },
      });
      await exec("git", ["-C", pushWork, "checkout", "-b", "visibility-check"]);
      await writeFile(path.join(pushWork, "visibility.txt"), "visibility change\n");
      await exec("git", ["-C", pushWork, "add", "."]);
      await exec("git", ["-C", pushWork, "-c", "user.name=Grace", "-c", "user.email=grace@soc.dev", "commit", "-m", "visibility check"]);

      await db.query(`UPDATE repositories SET visibility = 'private' WHERE name = 'widget' AND org_id = (SELECT id FROM organizations WHERE slug='socorg')`);

      const httpFetchAfter = await fetch(`${gitRefsUrl}?service=git-upload-pack`, { headers: { authorization } });
      expect(httpFetchAfter.status).toBe(403);
      const httpPushAfter = await fetch(`${gitRefsUrl}?service=git-receive-pack`, { headers: { authorization } });
      expect(httpPushAfter.status).toBe(403);
      await expect(exec("git", ["ls-remote", `ssh://git@localhost:${SSH_PORT}/socorg/widget.git`], {
        env: { ...process.env, GIT_SSH_COMMAND: ssh },
      })).rejects.toThrow();
      await expect(exec("git", ["-C", pushWork, "push", "origin", "HEAD:visibility-check"], {
        env: { ...process.env, GIT_SSH_COMMAND: ssh },
      })).rejects.toThrow();
    } finally {
      await db.query(`UPDATE repositories SET visibility = 'public' WHERE name = 'widget' AND org_id = (SELECT id FROM organizations WHERE slug='socorg')`);
      await rm(pushWork, { recursive: true, force: true }).catch(() => {});
    }
    await rm(gk, { recursive: true, force: true }).catch(() => {});
  });
});

// grace's jar shared across describes (registered in the stars describe).
const grace0 = { cookie: "" };

describe("webhooks", () => {
  const ada = { cookie: "" };
  let secret = "";

  beforeAll(async () => {
    await login(ada, "ada@soc.dev");
    const af = jarFetch(ada);
    const res = await af("/api/socorg/widget/hooks", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: `http://localhost:${HOOK_PORT}/hooks`, events: ["push", "pull_request", "pr_merged", "ping"] }),
    });
    const data = (await res.json()) as { secret?: string; id?: number };
    expect(data.secret).toBeTruthy();
    secret = data.secret!;
  });

  it("ping event is delivered on creation with a valid HMAC signature", async () => {
    await new Promise((r) => setTimeout(r, 1000));
    const ping = deliveries.find((d) => d.event === "ping");
    expect(ping).toBeTruthy();
    const expected = `sha256=${createHmac("sha256", secret).update(ping!.body, "utf8").digest("hex")}`;
    expect(ping!.signature).toBe(expected);
  });

  it("push triggers a signed push webhook with commit list", async () => {
    deliveries.length = 0;
    const work = await mkdtemp(path.join(tmpdir(), "wh-"));
    await exec("git", ["clone", `${BASE}/git/socorg/widget.git`, work]);
    await writeFile(path.join(work, "hook.txt"), "hooked\n");
    await exec("git", ["-C", work, "checkout", "-b", "hook-branch"]);
    await exec("git", ["-C", work, "add", "."]);
    await exec("git", ["-C", work, "-c", "user.name=T", "-c", "user.email=t@t.dev", "commit", "-m", "hook push"]);
    const patRes = await (await jarFetch(ada)("/api/pats", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "wh", scopes: ["repo:read", "repo:write"] }),
    })).json();
    await exec("git", ["-C", work, "push", `${BASE.replace("http://", `http://ada:${(patRes as { token: string }).token}@`)}/git/socorg/widget.git`, "HEAD:refs/heads/hook-branch"]);
    await rm(work, { recursive: true, force: true });

    await new Promise((r) => setTimeout(r, 1500));
    const push = deliveries.find((d) => d.event === "push");
    expect(push).toBeTruthy();
    const payload = JSON.parse(push!.body) as { ref?: string; commits?: Array<{ message: string }> };
    expect(payload.ref).toBe("refs/heads/hook-branch");
    expect(payload.commits?.some((c) => c.message === "hook push")).toBe(true);
    const expected = `sha256=${createHmac("sha256", secret).update(push!.body, "utf8").digest("hex")}`;
    expect(push!.signature).toBe(expected);
  });

  it("hook list requires write access; deliveries are recorded", async () => {
    const af = jarFetch(ada);
    const list = await af("/api/socorg/widget/hooks");
    const data = (await list.json()) as { webhooks: Array<{ url: string; deliveries: Array<{ event: string; status: string }> }> };
    expect(list.ok).toBe(true);
    expect(data.webhooks.length).toBeGreaterThan(0);
    const hook = data.webhooks[0]!;
    expect(hook.url).toContain(`:${HOOK_PORT}`);
    expect(hook.deliveries.some((d) => d.event === "push" && d.status === "delivered")).toBe(true);

    // Anonymous listing is rejected.
    const anon = await fetch(`${BASE}/api/socorg/widget/hooks`);
    expect(anon.status).toBe(401);
  });

  it("hook creation rejects non-http(s) URLs", async () => {
    const af = jarFetch(ada);
    const res = await af("/api/socorg/widget/hooks", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: "file:///etc/passwd", events: ["push"] }),
    });
    expect(res.status).toBe(400);
  });

  it("deleting a hook during a failed in-flight delivery removes its retry state", async () => {
    const af = jarFetch(ada);
    const hookList = await (await af("/api/socorg/widget/hooks")).json() as { webhooks: Array<{ id: number }> };
    const hookId = hookList.webhooks[0]!.id;
    deliveries.length = 0;

    let markArrived!: () => void;
    let releaseResponse!: () => void;
    const arrived = new Promise<void>((resolve) => { markArrived = resolve; });
    const response = new Promise<void>((resolve) => { releaseResponse = resolve; });
    pausedDelivery = { arrived: markArrived, response, status: 500 };

    const work = await mkdtemp(path.join(tmpdir(), "wh-race-"));
    try {
      await exec("git", ["clone", `${BASE}/git/socorg/widget.git`, work]);
      await writeFile(path.join(work, "delete-race.txt"), "in flight\n");
      await exec("git", ["-C", work, "checkout", "-b", "delete-race-branch"]);
      await exec("git", ["-C", work, "add", "."]);
      await exec("git", ["-C", work, "-c", "user.name=T", "-c", "user.email=t@t.dev", "commit", "-m", "delete race"]);
      const patRes = await (await af("/api/pats", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "wh-race", scopes: ["repo:read", "repo:write"] }),
      })).json() as { token: string };
      await exec("git", ["-C", work, "push", `${BASE.replace("http://", `http://ada:${patRes.token}@`)}/git/socorg/widget.git`, "HEAD:refs/heads/delete-race-branch"]);

      await waitUntil(() => deliveries.some((delivery) => delivery.event === "push"));
      await arrived;
      const deliveryId = Number(deliveries.find((delivery) => delivery.event === "push")!.id);
      expect(Number.isInteger(deliveryId)).toBe(true);

      const deleted = await af("/api/socorg/widget/hooks", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: hookId }),
      });
      expect(deleted.ok).toBe(true);
      expect((await db.query("SELECT id FROM webhooks WHERE id = $1", [hookId])).rowCount).toBe(0);
      expect((await db.query("SELECT id FROM webhook_deliveries WHERE id = $1", [deliveryId])).rowCount).toBe(0);

      releaseResponse();
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(deliveries.filter((delivery) => delivery.event === "push")).toHaveLength(1);
      expect((await db.query("SELECT id FROM webhook_deliveries WHERE id = $1", [deliveryId])).rowCount).toBe(0);

      const retry = await af("/api/socorg/widget/hooks", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "redeliver", deliveryId }),
      });
      expect(retry.status).toBe(404);
      expect(deliveries.filter((delivery) => delivery.event === "push")).toHaveLength(1);
    } finally {
      pausedDelivery = null;
      releaseResponse();
      await rm(work, { recursive: true, force: true });
    }

    // Leave a hook for the following test, which verifies deletion stops future pushes.
    const recreated = await af("/api/socorg/widget/hooks", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: `http://localhost:${HOOK_PORT}/hooks`, events: ["push", "pull_request", "pr_merged", "ping"] }),
    });
    expect(recreated.ok).toBe(true);
  });

  it("deleting a hook stops deliveries", async () => {
    const af = jarFetch(ada);
    const list = await (await af("/api/socorg/widget/hooks")).json() as { webhooks: Array<{ id: number }> };
    const id = list.webhooks[0]!.id;
    deliveries.length = 0;
    const del = await af("/api/socorg/widget/hooks", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id }),
    });
    expect(del.ok).toBe(true);

    // Push again — no delivery should arrive.
    const work = await mkdtemp(path.join(tmpdir(), "wh2-"));
    await exec("git", ["clone", `${BASE}/git/socorg/widget.git`, work]);
    await writeFile(path.join(work, "after-delete.txt"), "x\n");
    await exec("git", ["-C", work, "checkout", "-b", "silent-branch"]);
    await exec("git", ["-C", work, "add", "."]);
    await exec("git", ["-C", work, "-c", "user.name=T", "-c", "user.email=t@t.dev", "commit", "-m", "silent push"]);
    const patRes = await (await jarFetch(ada)("/api/pats", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "wh2", scopes: ["repo:read", "repo:write"] }),
    })).json();
    await exec("git", ["-C", work, "push", `${BASE.replace("http://", `http://ada:${(patRes as { token: string }).token}@`)}/git/socorg/widget.git`, "HEAD:refs/heads/silent-branch"]);
    await rm(work, { recursive: true, force: true });

    await new Promise((r) => setTimeout(r, 1500));
    expect(deliveries.filter((d) => d.event === "push")).toHaveLength(0);
  });
});

describe("release visibility and role authorization", () => {
  const owner = { cookie: "" };
  const reader = { cookie: "" };
  const writer = { cookie: "" };
  const stranger = { cookie: "" };
  const privateReleases = "/api/releaseowner/private-repo/releases";

  beforeAll(async () => {
    for (const account of [
      { jar: owner, email: "release-owner@soc.dev", name: "Release Owner", handle: "releaseowner" },
      { jar: reader, email: "release-reader@soc.dev", name: "Release Reader", handle: "releasereader" },
      { jar: writer, email: "release-writer@soc.dev", name: "Release Writer", handle: "releasewriter" },
      { jar: stranger, email: "release-stranger@soc.dev", name: "Release Stranger", handle: "releasestranger" },
    ]) {
      const response = await jarFetch(account.jar)("/api/auth/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: account.email, name: account.name, handle: account.handle, password: "longpassword1" }),
      });
      expect(response.status).toBe(200);
    }

    const createPrivate = await jarFetch(owner)("/api/repos", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ orgSlug: "releaseowner", name: "private-repo", visibility: "private" }),
    });
    expect(createPrivate.status).toBe(200);
    const createPublic = await jarFetch(owner)("/api/repos", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ orgSlug: "releaseowner", name: "public-repo", visibility: "public" }),
    });
    expect(createPublic.status).toBe(200);

    await db.query(`
      INSERT INTO org_members (org_id, user_id, role)
      SELECT org.id, users.id, account.role
      FROM organizations org
      JOIN (VALUES ('releasereader', 'read'), ('releasewriter', 'write')) AS account(handle, role)
        ON true
      JOIN users ON users.handle = account.handle
      WHERE org.slug = 'releaseowner'
      ON CONFLICT (org_id, user_id) DO UPDATE SET role = EXCLUDED.role
    `);

    const work = await mkdtemp(path.join(tmpdir(), "release-seed-"));
    try {
      await exec("git", ["init", "--quiet", work]);
      await exec("git", ["-C", work, "config", "user.name", "Release Owner"]);
      await exec("git", ["-C", work, "config", "user.email", "releaseowner@soc.dev"]);
      await writeFile(path.join(work, "README.md"), "release target\n");
      await exec("git", ["-C", work, "add", "."]);
      await exec("git", ["-C", work, "commit", "--quiet", "-m", "seed release target"]);
      await exec("git", ["--git-dir", path.join(DATA, "repos", "releaseowner", "private-repo.git"), "fetch", "--quiet", work, "HEAD:refs/heads/main"]);
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  });

  it("limits private release reads and writes to the right repository roles", async () => {
    const publicAnonymous = await fetch(`${BASE}/api/releaseowner/public-repo/releases`);
    expect(publicAnonymous.status).toBe(200);
    expect(await publicAnonymous.json()).toMatchObject({ releases: [] });

    const anonymousPrivate = await fetch(`${BASE}${privateReleases}`);
    expect(anonymousPrivate.status).toBe(404);
    const strangerPrivate = await jarFetch(stranger)(privateReleases);
    expect(strangerPrivate.status).toBe(404);

    const published = await jarFetch(owner)(privateReleases, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tagName: "v1.0.0", name: "Initial release" }),
    });
    expect(published.status).toBe(200);

    for (const member of [reader, writer]) {
      const list = await jarFetch(member)(privateReleases);
      expect(list.status).toBe(200);
      expect(await list.json()).toMatchObject({ releases: [{ tagName: "v1.0.0", name: "Initial release" }] });
    }

    const anonymousMutation = await fetch(`${BASE}${privateReleases}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tagName: "v1.1.0" }),
    });
    expect(anonymousMutation.status).toBe(401);
    const strangerMutation = await jarFetch(stranger)(privateReleases, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tagName: "v1.1.0" }),
    });
    expect(strangerMutation.status).toBe(404);
    const readMutation = await jarFetch(reader)(privateReleases, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tagName: "v1.1.0" }),
    });
    expect(readMutation.status).toBe(403);

    const writeMutation = await jarFetch(writer)(privateReleases, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tagName: "v1.1.0", name: "Writer release" }),
    });
    expect(writeMutation.status).toBe(200);
    const finalList = await jarFetch(owner)(privateReleases);
    expect(finalList.status).toBe(200);
    expect(await finalList.json()).toMatchObject({
      releases: [
        { tagName: "v1.1.0", name: "Writer release" },
        { tagName: "v1.0.0", name: "Initial release" },
      ],
    });
  });

  it("edits release metadata, rejects duplicate tags, and deletes Git refs with releases", async () => {
    const releasePath = (tag: string) => `${privateReleases}/${encodeURIComponent(tag)}`;
    const json = (method: string, value: unknown) => ({
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(value),
    });

    const duplicate = await jarFetch(owner)(privateReleases, json("POST", {
      tagName: "v1.0.0",
      name: "Conflicting release",
    }));
    expect(duplicate.status).toBe(409);

    const anonymousEdit = await fetch(`${BASE}${releasePath("v1.0.0")}`, json("PATCH", { name: "Unauthorized" }));
    expect(anonymousEdit.status).toBe(401);
    const outsiderEdit = await jarFetch(stranger)(releasePath("v1.0.0"), json("PATCH", { name: "Unauthorized" }));
    expect(outsiderEdit.status).toBe(404);
    const readerEdit = await jarFetch(reader)(releasePath("v1.0.0"), json("PATCH", { name: "Unauthorized" }));
    expect(readerEdit.status).toBe(403);

    const invalidEdit = await jarFetch(writer)(releasePath("v1.0.0"), json("PATCH", { name: "  " }));
    expect(invalidEdit.status).toBe(400);
    const immutableEdit = await jarFetch(writer)(releasePath("v1.0.0"), json("PATCH", { tagName: "v2.0.0" }));
    expect(immutableEdit.status).toBe(400);
    const edited = await jarFetch(writer)(releasePath("v1.0.0"), json("PATCH", {
      name: "Updated release",
      notes: "Updated notes",
      prerelease: true,
    }));
    expect(edited.status).toBe(200);
    const updatedList = await jarFetch(owner)(privateReleases);
    expect(await updatedList.json()).toMatchObject({
      releases: [
        { tagName: "v1.1.0", name: "Writer release" },
        { tagName: "v1.0.0", name: "Updated release", notes: "Updated notes", isPrerelease: true },
      ],
    });

    const anonymousDelete = await fetch(`${BASE}${releasePath("v1.1.0")}`, { method: "DELETE" });
    expect(anonymousDelete.status).toBe(401);
    const readerDelete = await jarFetch(reader)(releasePath("v1.1.0"), { method: "DELETE" });
    expect(readerDelete.status).toBe(403);
    const outsiderDelete = await jarFetch(stranger)(releasePath("v1.1.0"), { method: "DELETE" });
    expect(outsiderDelete.status).toBe(404);

    const deleted = await jarFetch(writer)(releasePath("v1.1.0"), { method: "DELETE" });
    expect(deleted.status).toBe(200);
    const bareRepo = path.join(DATA, "repos", "releaseowner", "private-repo.git");
    await expect(exec("git", ["--git-dir", bareRepo, "show-ref", "--verify", "--quiet", "refs/tags/v1.1.0"])).rejects.toThrow();
    const remaining = await jarFetch(owner)(privateReleases);
    expect(await remaining.json()).toMatchObject({ releases: [{ tagName: "v1.0.0", name: "Updated release" }] });

    const ownerDelete = await jarFetch(owner)(releasePath("v1.0.0"), { method: "DELETE" });
    expect(ownerDelete.status).toBe(200);
    await expect(exec("git", ["--git-dir", bareRepo, "show-ref", "--verify", "--quiet", "refs/tags/v1.0.0"])).rejects.toThrow();
    const empty = await jarFetch(owner)(privateReleases);
    expect(await empty.json()).toMatchObject({ releases: [] });
  });
});

describe("graceful SSH shutdown", () => {
  it("stops new SSH sessions and exits an active Git transfer within the deadline", async () => {
    const work = await mkdtemp(path.join(tmpdir(), "ssh-shutdown-seed-"));
    const clone = path.join(work, "active-clone");
    const branch = "shutdown-fetch";
    const ada = { cookie: "" };
    await login(ada, "ada@soc.dev");
    const tokenResponse = await jarFetch(ada)("/api/pats", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "shutdown-fixture", scopes: ["repo:read", "repo:write"] }),
    });
    expect(tokenResponse.ok).toBe(true);
    const { token } = await tokenResponse.json() as { token: string };
    const uploadPackCount = (serverOutput.match(/\[ssh\] git-upload-pack socorg\/widget pid=/g) ?? []).length;
    let transfer: ReturnType<typeof spawn> | undefined;
    try {
      await exec("git", ["clone", `${BASE}/git/socorg/widget.git`, work]);
      await exec("git", ["-C", work, "checkout", "-b", branch]);
      await writeFile(path.join(work, "shutdown-payload.bin"), randomBytes(32 * 1024 * 1024));
      await exec("git", ["-C", work, "add", "shutdown-payload.bin"]);
      await exec("git", ["-C", work, "-c", "user.name=T", "-c", "user.email=t@t.dev", "commit", "-m", "large shutdown fixture"]);
      const pushUrl = BASE.replace("http://", `http://ada:${token}@`) + "/git/socorg/widget.git";
      await exec("git", ["-C", work, "push", pushUrl, `HEAD:refs/heads/${branch}`]);

      const ssh = `ssh -F /dev/null -i ${adaSshPrivateKey} -p ${SSH_PORT} -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null`;
      transfer = spawn("git", ["clone", "--quiet", "--single-branch", "--branch", branch,
        `ssh://git@localhost:${SSH_PORT}/socorg/widget.git`, clone], {
        env: { ...process.env, GIT_SSH_COMMAND: ssh },
        stdio: "ignore",
      });
      await waitUntil(() => (serverOutput.match(/\[ssh\] git-upload-pack socorg\/widget pid=/g) ?? []).length > uploadPackCount);
      expect(transfer.exitCode).toBeNull();

      process.kill(server!.pid!, "SIGTERM");
      await waitUntil(() => serverOutput.includes("SIGTERM received — draining"));
      await Promise.all([waitForExit(transfer, 10_000), waitForExit(server!, 15_000)]);
      await expect(exec("git", ["ls-remote", `ssh://git@localhost:${SSH_PORT}/socorg/widget.git`], {
        env: { ...process.env, GIT_SSH_COMMAND: ssh },
        timeout: 5_000,
      })).rejects.toThrow();
      expect(transfer.exitCode).not.toBe(0);
      expect(transfer.exitCode ?? transfer.signalCode).not.toBeNull();
    } finally {
      if (transfer && transfer.exitCode === null && transfer.signalCode === null) transfer.kill("SIGKILL");
      await rm(work, { recursive: true, force: true });
    }
  });
});
