// E2E integration: boots a real forge server on a test port, seeds it, then
// runs genuine `git clone`/`git push` flows over HTTP and verifies the
// AI-native pipeline (auto-PR, review findings, preview, index, Q&A, merge).

import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { pipeline, Transform } from "node:stream";
import { promisify } from "node:util";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import pg from "pg";
import { testDbDsn } from "./helpers/db";
import { freePort } from "./free-port";
import { stopTestServer } from "./server-process";
import { dockerSandboxAvailable, stopDockerPreview } from "@forge/sandbox";

const exec = promisify(execFile);

const PORT = await freePort();
const BASE = `http://localhost:${PORT}`;
const TEST_DB = process.env.FORGE_TEST_DB ?? "forge_test";
const ROOT = process.cwd();
const DATA = path.join(ROOT, `data-git-flow-test-${process.pid}`);
const NEXT_DIST = `.next-git-flow-test-${process.pid}`;
const HOOK_TOKEN = "git-flow-hook-token";
const LIVE_PREVIEW_DOCKER_AVAILABLE = await dockerSandboxAvailable();

let server: ReturnType<typeof spawn> | null = null;
let work = "";
let pat = "";
let cookie = "";

/** Session-authenticated fetch. */
async function sfetch(path: string, init?: RequestInit): Promise<Response> {
  return serverFetch(`${BASE}${path}`, {
    ...init,
    headers: { ...(init?.headers ?? {}), ...(cookie ? { cookie } : {}) },
  });
}

/** Use a one-shot socket so long-running Git subprocesses cannot leave API
 * requests dependent on an idle keep-alive connection from an earlier test. */
async function serverFetch(input: string | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(input, BASE);
  const headers = Object.fromEntries(new Headers(init?.headers).entries());
  const body = init?.body;

  try {
    return await new Promise<Response>((resolve, reject) => {
      const request = httpRequest(url, {
        method: init?.method,
        headers,
        agent: false,
        signal: init?.signal,
      }, (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer | string) => chunks.push(Buffer.from(chunk)));
        response.on("error", reject);
        response.on("end", () => {
          const responseHeaders = new Headers();
          for (const [name, value] of Object.entries(response.headers)) {
            if (value === undefined) continue;
            for (const part of Array.isArray(value) ? value : [value]) responseHeaders.append(name, part);
          }
          const status = response.statusCode ?? 502;
          const responseBody = status === 204 || status === 205 || status === 304 ? null : Buffer.concat(chunks);
          resolve(new Response(responseBody, { status, headers: responseHeaders }));
        });
      });
      request.on("error", reject);
      if (typeof body === "string" || body instanceof Uint8Array) request.write(body);
      else if (body !== undefined && body !== null) {
        reject(new Error("Git-flow serverFetch only supports string and byte request bodies"));
        request.destroy();
        return;
      }
      request.end();
    });
  } catch (error) {
    const log = await readFile("/tmp/forge-e2e-server.log", "utf8").catch(() => "");
    const recentLog = log.slice(-4_000);
    const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    const serverState = server ? `pid=${server.pid}, exit=${server.exitCode}, signal=${server.signalCode}` : "not started";
    throw new Error(`Git-flow HTTP request to ${url.pathname} failed (${detail}); server ${serverState}.${recentLog ? `\nRecent server log:\n${recentLog}` : ""}`);
  }
}
const db = new pg.Client({ connectionString: testDbDsn(TEST_DB) });

async function waitForServer(timeoutMs = 90_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await serverFetch(`${BASE}/login`);
      if (res.ok) {
        // serverFetch consumes each response before resolving.
        return;
      }
      await res.body?.cancel();
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("server did not start in time");
}

async function startGitFlowServer(): Promise<void> {
  server = spawn("pnpm", ["exec", "tsx", "src/server/server.ts"], {
    cwd: ROOT,
    detached: true,
    env: {
      ...process.env,
      FORGE_PORT: String(PORT),
      FORGE_SSH_PORT: "0",
      FORGE_PREVIEW_BIND: "127.0.0.1",
      FORGE_PREVIEW_EXTERNAL_URL: `http://localhost:${PORT}`,
      FORGE_PREVIEW_PROTOCOL: "http",
      DATABASE_URL: testDbDsn(TEST_DB),
      FORGE_STORAGE_ROOT: DATA,
      FORGE_NEXT_DIST_DIR: NEXT_DIST,
      FORGE_HOOK_TOKEN: HOOK_TOKEN,
      // Ensure CGI requests without a valid client header cannot inherit this.
      HTTP_GIT_PROTOCOL: "version=2",
      ANTHROPIC_API_KEY: "",
      FORGE_EMBEDDINGS_URL: "",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const runningServer = server;
  const { openSync, writeSync, closeSync } = await import("node:fs");
  const logFd = openSync("/tmp/forge-e2e-server.log", "a");
  runningServer.stdout?.on("data", (data) => writeSync(logFd, data));
  runningServer.stderr?.on("data", (data) => writeSync(logFd, data));
  // `exit` can fire while stdio still has buffered `data` events. Closing here
  // races those writes; ChildProcess `close` runs only after both streams end.
  runningServer.once("close", () => closeSync(logFd));
  await waitForServer();
}

/** Wait until at least `minDone` jobs of a queue type reached done/failed. */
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
  const recent = await db.query<{
    id: number;
    queue_status: string;
    run_status: string | null;
    error: string | null;
    last_message: string | null;
  }>(`
    SELECT jq.id, jq.status AS queue_status, jr.status AS run_status,
      COALESCE(jq.error, jr.error) AS error, latest.message AS last_message
    FROM job_queue jq
    LEFT JOIN job_runs jr ON jr.job_queue_id = jq.id
    LEFT JOIN LATERAL (
      SELECT message FROM job_events WHERE job_run_id = jr.id ORDER BY id DESC LIMIT 1
    ) latest ON true
    WHERE jq.queue = $1
    ORDER BY jq.id DESC
    LIMIT 5
  `, [queue]);
  const details = recent.rows.map((job) => {
    const reason = job.error ?? job.last_message ?? "no job log yet";
    return `job ${job.id}: queue=${job.queue_status}, run=${job.run_status ?? "unstarted"}, detail=${reason.slice(0, 400)}`;
  }).join("; ");
  throw new Error(`job ${queue} did not reach ${minDone} completions; ${details || "no matching jobs"}`);
}

async function waitForPrJob(queue: string, prId: number, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await db.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM job_queue
       WHERE queue = $1 AND payload->>'prId' = $2 AND status IN ('done', 'failed')`,
      [queue, String(prId)],
    );
    if ((result.rows[0]?.count ?? 0) > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  throw new Error(`job ${queue} for PR ${prId} did not finish`);
}

async function waitForIndexReady(repoName: string, branch: string, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await db.query<{ status: string; error: string | null }>(
      `SELECT status, error FROM embedding_indexes
       WHERE repo_id = (SELECT id FROM repositories WHERE name = $1) AND branch = $2`,
      [repoName, branch],
    );
    const profile = result.rows[0];
    if (profile?.status === "ready") return;
    if (profile?.status === "failed") throw new Error(`semantic index failed: ${profile.error ?? "no error detail"}`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  const profile = await db.query<{ status: string; error: string | null }>(
    `SELECT status, error FROM embedding_indexes
     WHERE repo_id = (SELECT id FROM repositories WHERE name = $1) AND branch = $2`,
    [repoName, branch],
  );
  throw new Error(`semantic index did not become ready: ${profile.rows[0]?.status ?? "missing"}`);
}

async function waitForPushWebhookCount(webhookId: number, expected: number, timeoutMs = 5_000): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  let count = 0;
  while (Date.now() < deadline) {
    const result = await db.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM webhook_deliveries WHERE webhook_id = $1 AND event = 'push'`,
      [webhookId],
    );
    count = result.rows[0]?.count ?? 0;
    if (count >= expected) return count;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return count;
}

async function git(args: string[], opts?: { cwd?: string }) {
  if (opts?.cwd === "") throw new Error("Git-flow test refused to run without its initialized fixture directory.");
  // Never let an unexpected auth prompt block the suite on an interactive tty.
  return exec("git", args, {
    cwd: opts?.cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", SSH_ASKPASS: "" },
  });
}

async function startSlowHttpProxy(): Promise<{ url: string; close(): Promise<void> }> {
  const proxy = createServer((incoming, outgoing) => {
    const upstream = httpRequest(new URL(incoming.url ?? "/", BASE), {
      method: incoming.method,
      headers: { ...incoming.headers, host: new URL(BASE).host },
    }, (response) => {
      const headers = { ...response.headers };
      delete headers.connection;
      delete headers["transfer-encoding"];
      outgoing.writeHead(response.statusCode ?? 502, headers);
      const throttler = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          setTimeout(() => callback(null, chunk), 4);
        },
      });
      response.on("aborted", () => outgoing.destroy(new Error("upstream Git response was aborted")));
      pipeline(response, throttler, outgoing, (error) => {
        if (error && !outgoing.destroyed) outgoing.destroy(error);
      });
    });
    upstream.on("error", () => {
      if (outgoing.destroyed) return;
      if (!outgoing.headersSent) outgoing.writeHead(502, { "Content-Type": "text/plain" });
      outgoing.end("upstream git request failed");
    });
    incoming.on("aborted", () => upstream.destroy());
    outgoing.on("close", () => {
      if (!outgoing.writableEnded) upstream.destroy();
    });
    incoming.pipe(upstream);
  });

  await new Promise<void>((resolve, reject) => {
    proxy.once("error", reject);
    proxy.listen(0, "127.0.0.1", resolve);
  });
  const address = proxy.address();
  if (!address || typeof address === "string") throw new Error("slow proxy did not bind a TCP port");
  return {
    url: `http://127.0.0.1:${(address as AddressInfo).port}`,
    close: () => new Promise((resolve, reject) => {
      proxy.close((error) => error ? reject(error) : resolve());
      proxy.closeAllConnections();
    }),
  };
}

beforeAll(async () => {
  // Wipe storage root first: stale bare repos outlive DB resets and
  // break pushes with non-fast-forward on re-runs.
  await rm(DATA, { recursive: true, force: true }).catch(() => {});
  await db.connect();
  await startGitFlowServer();
  work = await mkdtemp(path.join(tmpdir(), "forge-e2e-"));
}, 180_000);

afterAll(async () => {
  await stopTestServer(server);
  if (work) await rm(work, { recursive: true, force: true }).catch(() => {});
  await rm(DATA, { recursive: true, force: true }).catch(() => {});
  await rm(path.join(ROOT, NEXT_DIST), { recursive: true, force: true }).catch(() => {});
  await db.end().catch(() => {});
});

describe("seed + users", () => {
  it("registers the demo user, then creates a PAT", async () => {
    const r = await db.query(`SELECT count(*)::int AS n FROM users`);
    expect((r.rows[0] as { n: number }).n).toBe(0);

    const reg = await serverFetch(`${BASE}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "ada@acme.dev", name: "Ada Lovelace", handle: "ada", password: "longpassword1" }),
    });
    expect(reg.ok).toBe(true);
    cookie = (reg.headers.get("set-cookie") ?? "").split(";")[0]!;
    expect(cookie).toMatch(/^forge_session=/);
    void cookie; // used by sfetch

    await db.query(`INSERT INTO organizations (slug, name, owner_id) VALUES ('acme2', 'ACME', 1)`);

    const res = await sfetch(`/api/pats`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "e2e", scopes: ["repo:read", "repo:write"] }),
    });
    const data = (await res.json()) as { token: string };
    pat = data.token;
    expect(pat).toMatch(/^forge_pat_/);
  });
});

describe("git over HTTP", () => {
  let freshDir = "";
  let freshRepoSetupAttempted = false;
  let freshRepoReady = false;

  beforeEach((context) => {
    if (freshRepoSetupAttempted && !freshRepoReady) {
      context.skip("the repository bootstrap test failed; dependent Git-flow checks are skipped");
    }
  });

  it("creates the repo via /api/repos, clones the empty repo, pushes main", async () => {
    freshRepoSetupAttempted = true;
    if (!work || !path.isAbsolute(work)) throw new Error("Git-flow test workspace was not initialized.");
    const res = await sfetch(`/api/repos`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ orgSlug: "acme2", name: "fresh", visibility: "public" }),
    });
    const responseBody = await res.text();
    expect(res.ok, responseBody).toBe(true);

    freshDir = path.join(work, "fresh");
    await git(["-c", "protocol.version=2", "clone", `${BASE}/git/acme2/fresh.git`, freshDir]);
    await git(["-c", "user.name=T", "-c", "user.email=t@t", "commit", "--allow-empty", "-m", "init"], { cwd: freshDir });
    await git(["branch", "-M", "main"], { cwd: freshDir });
    await git(["push", `http://ada:${pat}@localhost:${PORT}/git/acme2/fresh.git`, "main"], { cwd: freshDir });

    const r = await db.query(
      `SELECT name FROM branches WHERE repo_id = (SELECT id FROM repositories WHERE name='fresh')`,
    );
    expect(r.rows).toContainEqual({ name: "main" });
    freshRepoReady = true;
  });

  it("negotiates protocol v2 for HTTP fetches", async () => {
    const advertisement = await serverFetch(
      `${BASE}/git/acme2/fresh.git/info/refs?service=git-upload-pack`,
      { headers: { "Git-Protocol": "version=2" } },
    );
    expect(advertisement.status).toBe(200);
    expect(advertisement.headers.get("content-type")).toContain("git-upload-pack-advertisement");
    expect(await advertisement.text()).toContain("version 2");

    const unsupportedAdvertisement = await serverFetch(
      `${BASE}/git/acme2/fresh.git/info/refs?service=git-upload-pack`,
      { headers: { "Git-Protocol": "version=1" } },
    );
    expect(unsupportedAdvertisement.status).toBe(200);
    expect(await unsupportedAdvertisement.text()).not.toContain("version 2");

    await git(["-c", "protocol.version=2", "fetch", "origin"], { cwd: freshDir });
    const fetchedMain = await git(["rev-parse", "origin/main"], { cwd: freshDir });
    expect(fetchedMain.stdout.trim()).toMatch(/^[0-9a-f]{40}$/);
  });

  it("denies a Git push made with a read-only personal access token", async () => {
    const tokenResponse = await sfetch("/api/pats", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "read-only-git-flow", scopes: ["repo:read"] }),
    });
    expect(tokenResponse.ok).toBe(true);
    const { token } = (await tokenResponse.json()) as { token: string };

    const pushAdvertisement = await serverFetch(
      `${BASE}/git/acme2/fresh.git/info/refs?service=git-receive-pack`,
      { headers: { Authorization: `Basic ${Buffer.from(`ada:${token}`).toString("base64")}` } },
    );
    expect(pushAdvertisement.status).toBe(403);
    expect(await pushAdvertisement.text()).toContain("missing scope: repo:write");

    const pushRejected = await git([
      "-c", "credential.helper=", "push",
      `http://ada:${token}@localhost:${PORT}/git/acme2/fresh.git`,
      "HEAD:denied-read-only",
    ], { cwd: freshDir }).then(() => false, () => true);
    expect(pushRejected).toBe(true);

    const branch = await db.query(
      `SELECT 1 FROM branches WHERE repo_id = (SELECT id FROM repositories WHERE name='fresh') AND name='denied-read-only'`,
    );
    expect(branch.rows).toHaveLength(0);
  });

  it("streams a large pack to a throttled HTTP client", async () => {
    const payload = randomBytes(8 * 1024 * 1024);
    await git(["checkout", "-q", "-b", "large-fetch"], { cwd: freshDir });
    await writeFile(path.join(freshDir, "large-transfer.bin"), payload);
    await git(["add", "large-transfer.bin"], { cwd: freshDir });
    await git([
      "-c", "user.name=T", "-c", "user.email=t@t",
      "commit", "-q", "-m", "large pack fixture",
    ], { cwd: freshDir });
    await git([
      "push", "-q", `http://ada:${pat}@localhost:${PORT}/git/acme2/fresh.git`, "HEAD:large-fetch",
    ], { cwd: freshDir });
    const expectedSha = (await git(["rev-parse", "HEAD"], { cwd: freshDir })).stdout.trim();
    await git(["checkout", "-q", "main"], { cwd: freshDir });

    const proxy = await startSlowHttpProxy();
    const cloneDir = path.join(work, "slow-fetch-clone");
    const startedAt = Date.now();
    try {
      await git([
        "clone", "--quiet", "--single-branch", "--branch", "large-fetch",
        `${proxy.url}/git/acme2/fresh.git`, cloneDir,
      ]);
    } finally {
      await proxy.close();
    }

    expect(Date.now() - startedAt).toBeGreaterThan(100);
    expect((await git(["rev-parse", "HEAD"], { cwd: cloneDir })).stdout.trim()).toBe(expectedSha);
    expect(await readFile(path.join(cloneDir, "large-transfer.bin"))).toEqual(payload);
  });

  it("creates an intent via the API (number 1 in repo fresh)", async () => {
    const res = await sfetch(`/api/acme2/fresh/issues`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Add support for health endpoint", description: "liveness probe", kind: "intent" }),
    });
    const data = (await res.json()) as { number: number; labels: string[]; triageMode: string };
    expect(data.number).toBe(1);
    expect(data.labels).toContain("feature");
    expect(data.triageMode).toBe("heuristic");
    const issuePage = await sfetch(`/acme2/fresh/issues/${data.number}`);
    expect(await issuePage.text()).toContain("Auto-labeled");

    const manual = await sfetch(`/api/acme2/fresh/issues`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Manual label review", labels: ["custom"] }),
    });
    const manualData = (await manual.json()) as { number: number; labels: string[]; triageMode: string };
    expect(manualData).toMatchObject({ number: 2, labels: ["custom"], triageMode: "manual" });
    const manualPage = await sfetch(`/acme2/fresh/issues/${manualData.number}`);
    expect(await manualPage.text()).toContain("Labels selected manually");
  });

  it("pushes an intent branch and auto-opens a PR with review + preview", async () => {
    await git(["checkout", "-q", "-b", "i1-health"], { cwd: freshDir });
    await exec("bash", ["-c", `echo 'export const health = () => "ok";' > ${freshDir}/health.ts`]);
    await writeFile(path.join(freshDir, "package.json"), JSON.stringify({
      name: "fresh",
      version: "1.0.0",
      scripts: { build: `node -e 'if (!require("is-number")(7)) process.exit(1); console.log("built-with-dependency")'` },
      dependencies: { "is-number": "7.0.0" },
    }));
    await git(["add", "."], { cwd: freshDir });
    await git(["-c", "user.name=T", "-c", "user.email=t@t", "commit", "-q", "-m", "feat: health"], { cwd: freshDir });
    await git(["push", "-q", `http://ada:${pat}@localhost:${PORT}/git/acme2/fresh.git`, "HEAD:i1-health"], { cwd: freshDir });

    // PR auto-opened against intent #1
    const prs = await db.query<{ number: number; head_branch: string; intent_id: number }>(
      `SELECT number, head_branch, intent_id FROM pull_requests`,
    );
    expect(prs.rows.length).toBe(1);
    expect(prs.rows[0]!.head_branch).toBe("i1-health");
    expect(prs.rows[0]!.intent_id).not.toBeNull();

    // Worker ran the review + preview jobs for the PR
    await waitJobCount("pr_review", 1);
    const reviewedPr = await db.query<{ review_mode: string | null }>(
      `SELECT review_mode FROM pull_requests WHERE head_branch = 'i1-health'`,
    );
    expect(reviewedPr.rows[0]?.review_mode).toBe("heuristic");
    const rc = await db.query(`SELECT count(*)::int AS n FROM review_comments`);
    expect((rc.rows[0] as { n: number }).n).toBeGreaterThan(0);

    await waitJobCount("preview_build", 1, 190_000);
    const prev = await db.query<{ id: number; status: string; url: string | null; build_log: unknown }>(
      `SELECT id, status, url, build_log FROM previews ORDER BY id DESC LIMIT 1`,
    );
    expect(prev.rows).toHaveLength(1);
    const preview = prev.rows[0]!;
    expect(preview.url).toBeNull();
    expect(preview.status, JSON.stringify(preview.build_log))
      .toBe(LIVE_PREVIEW_DOCKER_AVAILABLE ? "succeeded" : "failed");

    const prRows = await db.query<{ id: number; number: number }>(
      `SELECT id, number FROM pull_requests WHERE head_branch = 'i1-health'`,
    );
    expect(prRows.rows).toHaveLength(1);
    const pr = prRows.rows[0]!;
    const runRows = await db.query<{ repo_id: number | null; pr_id: number | null; started_at: Date | null }>(
      `SELECT repo_id, pr_id, started_at FROM job_runs WHERE type = 'preview_build' AND pr_id = $1`,
      [pr.id],
    );
    expect(runRows.rows).toHaveLength(1);
    expect(runRows.rows[0]!.repo_id).not.toBeNull();
    expect(runRows.rows[0]!.started_at).not.toBeNull();

    const events = await db.query<{ message: string }>(
      `SELECT je.message FROM job_events je JOIN job_runs jr ON jr.id = je.job_run_id WHERE jr.pr_id = $1 AND jr.type = 'preview_build' ORDER BY je.id`,
      [pr.id],
    );
    expect(events.rows.length).toBeGreaterThan(0);
    if (LIVE_PREVIEW_DOCKER_AVAILABLE) {
      expect(events.rows.some((event) => event.message.includes("built-with-dependency"))).toBe(true);
    }

    // A historical successful build can still be displayed as a completed check.
    if (LIVE_PREVIEW_DOCKER_AVAILABLE) {
      await db.query(`UPDATE previews SET status = 'running' WHERE id = $1`, [preview.id]);
    }
    const prPage = await serverFetch(`${BASE}/acme2/fresh/pulls/${pr.number}`);
    const prHtml = await prPage.text();
    expect(prHtml).toContain("heuristic mode");
    expect(prHtml).toContain("Build check");
    if (LIVE_PREVIEW_DOCKER_AVAILABLE) {
      expect(prHtml).toContain("succeeded");
      expect(prHtml).toContain("no live start script");
    }
  }, 210_000);

  it("repairs intent links on a duplicate push callback without duplicating PRs or checks", async () => {
    const pr = await db.query<{ id: number; number: number }>(
      `SELECT id, number FROM pull_requests WHERE head_branch = 'i1-health' AND status = 'open'`,
    );
    expect(pr.rows).toHaveLength(1);
    const intent = await db.query<{ id: number; linked_pr_id: number | null; status: string }>(
      `SELECT id, linked_pr_id, status FROM intents WHERE number = 1 AND repo_id = (SELECT id FROM repositories WHERE name = 'fresh')`,
    );
    const branch = await db.query<{ commit_sha: string }>(
      `SELECT commit_sha FROM branches WHERE name = 'i1-health' AND repo_id = (SELECT id FROM repositories WHERE name = 'fresh')`,
    );
    expect(intent.rows).toHaveLength(1);
    expect(branch.rows).toHaveLength(1);

    const linksBefore = await db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM intent_links WHERE intent_id = $1`, [intent.rows[0]!.id],
    );
    const pullRequestCountBefore = await db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pull_requests WHERE head_branch = 'i1-health'`,
    );
    await db.query(`UPDATE intents SET linked_pr_id = NULL, status = 'open' WHERE id = $1`, [intent.rows[0]!.id]);
    await db.query(`DELETE FROM intent_links WHERE intent_id = $1 AND kind = 'pr'`, [intent.rows[0]!.id]);
    const jobsBefore = await db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM job_queue WHERE queue IN ('pr_review', 'preview_build', 'semantic_index')`,
    );
    const openPrEventsBefore = await db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM activities WHERE type = 'pr_opened' AND repo_id = (SELECT id FROM repositories WHERE name = 'fresh')`,
    );
    const hook = await db.query<{ id: number }>(`
      INSERT INTO webhooks (repo_id, url, secret, events, active)
      SELECT id, 'http://127.0.0.1:1', 'replay-test-secret', '["push"]'::jsonb, true
      FROM repositories WHERE name = 'fresh'
      RETURNING id
    `);
    expect(hook.rows).toHaveLength(1);

    const retry = await serverFetch(`${BASE}/internal/hooks/post-receive`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Forge-Hook-Token": HOOK_TOKEN },
      body: JSON.stringify({
        org: "acme2",
        repo: "fresh",
        // Replay the original branch-creation callback after its effects have
        // committed. The live ref and database already point to this commit.
        updates: [{ old: "0".repeat(40), new: branch.rows[0]!.commit_sha, ref: "refs/heads/i1-health" }],
      }),
    });
    expect(retry.status).toBe(200);
    expect(await waitForPushWebhookCount(hook.rows[0]!.id, 1)).toBe(1);

    const duplicateRetry = await serverFetch(`${BASE}/internal/hooks/post-receive`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Forge-Hook-Token": HOOK_TOKEN },
      body: JSON.stringify({
        org: "acme2",
        repo: "fresh",
        updates: [{ old: "0".repeat(40), new: branch.rows[0]!.commit_sha, ref: "refs/heads/i1-health" }],
      }),
    });
    expect(duplicateRetry.status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 500));
    const pushDeliveries = await db.query<{ count: number; deduped: number }>(
      `SELECT count(*)::int AS count, count(DISTINCT dedupe_key)::int AS deduped
       FROM webhook_deliveries WHERE webhook_id = $1 AND event = 'push'`,
      [hook.rows[0]!.id],
    );
    expect(pushDeliveries.rows[0]).toEqual({ count: 1, deduped: 1 });

    const repaired = await db.query<{ linked_pr_id: number | null; status: string }>(
      `SELECT linked_pr_id, status FROM intents WHERE id = $1`, [intent.rows[0]!.id],
    );
    expect(repaired.rows[0]).toMatchObject({ linked_pr_id: pr.rows[0]!.id, status: "in_review" });
    const prLink = await db.query<{ value: string }>(
      `SELECT value FROM intent_links WHERE intent_id = $1 AND kind = 'pr'`, [intent.rows[0]!.id],
    );
    expect(prLink.rows).toEqual([{ value: String(pr.rows[0]!.number) }]);

    const jobsAfter = await db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM job_queue WHERE queue IN ('pr_review', 'preview_build', 'semantic_index')`,
    );
    expect(jobsAfter.rows).toEqual(jobsBefore.rows);
    const openPrs = await db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pull_requests WHERE head_branch = 'i1-health' AND status = 'open'`,
    );
    expect(openPrs.rows[0]!.n).toBe(1);
    const pullRequestCountAfter = await db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pull_requests WHERE head_branch = 'i1-health'`,
    );
    expect(pullRequestCountAfter.rows).toEqual(pullRequestCountBefore.rows);
    const linksAfter = await db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM intent_links WHERE intent_id = $1`, [intent.rows[0]!.id],
    );
    expect(linksAfter.rows).toEqual(linksBefore.rows);
    const openPrEventsAfter = await db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM activities WHERE type = 'pr_opened' AND repo_id = (SELECT id FROM repositories WHERE name = 'fresh')`,
    );
    expect(openPrEventsAfter.rows).toEqual(openPrEventsBefore.rows);
    const branchAfter = await db.query<{ commit_sha: string }>(
      `SELECT commit_sha FROM branches WHERE name = 'i1-health' AND repo_id = (SELECT id FROM repositories WHERE name = 'fresh')`,
    );
    expect(branchAfter.rows).toEqual([{ commit_sha: branch.rows[0]!.commit_sha }]);
  });

  it("rolls back a partial post-receive sync and restores missing jobs on replay", async () => {
    const branch = await db.query<{ commit_sha: string }>(
      `SELECT commit_sha FROM branches WHERE name = 'i1-health' AND repo_id = (SELECT id FROM repositories WHERE name = 'fresh')`,
    );
    const pr = await db.query<{ id: number; head_sha: string }>(
      `SELECT id, head_sha FROM pull_requests WHERE head_branch = 'i1-health' AND status = 'open'`,
    );
    expect(branch.rows).toHaveLength(1);
    expect(pr.rows).toHaveLength(1);
    const oldSha = branch.rows[0]!.commit_sha;
    const gitDir = path.join(DATA, "repos", "acme2", "fresh.git");
    const tree = (await git(["--git-dir", gitDir, "rev-parse", `${oldSha}^{tree}`])).stdout.trim();
    const newSha = (await git([
      "--git-dir", gitDir,
      "-c", "user.name=Recovery Test",
      "-c", "user.email=recovery@corp.dev",
      "commit-tree", tree, "-p", oldSha, "-m", "Post-receive recovery commit",
    ])).stdout.trim();
    await git(["--git-dir", gitDir, "update-ref", "refs/heads/i1-health", newSha, oldSha]);

    const reviewJobsBefore = await db.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM job_queue WHERE queue = 'pr_review' AND payload->>'prId' = $1`,
      [String(pr.rows[0]!.id)],
    );
    await db.query(`
      CREATE FUNCTION fail_preview_enqueue() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.queue = 'preview_build' AND NEW.payload->>'commitSha' = '${newSha}' THEN
          RAISE EXCEPTION 'injected post-receive queue failure';
        END IF;
        RETURN NEW;
      END $$;
    `);
    await db.query("CREATE TRIGGER fail_preview_enqueue BEFORE INSERT ON job_queue FOR EACH ROW EXECUTE FUNCTION fail_preview_enqueue()");
    try {
      const failedCallback = await serverFetch(`${BASE}/internal/hooks/post-receive`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Forge-Hook-Token": HOOK_TOKEN },
        body: JSON.stringify({ org: "acme2", repo: "fresh", updates: [{ old: oldSha, new: newSha, ref: "refs/heads/i1-health" }] }),
      });
      expect(failedCallback.status).toBe(500);
    } finally {
      await db.query("DROP TRIGGER IF EXISTS fail_preview_enqueue ON job_queue").catch(() => {});
      await db.query("DROP FUNCTION IF EXISTS fail_preview_enqueue()").catch(() => {});
    }

    const branchAfterFailure = await db.query<{ commit_sha: string }>(
      `SELECT commit_sha FROM branches WHERE name = 'i1-health' AND repo_id = (SELECT id FROM repositories WHERE name = 'fresh')`,
    );
    const prAfterFailure = await db.query<{ head_sha: string }>(
      `SELECT head_sha FROM pull_requests WHERE id = $1`, [pr.rows[0]!.id],
    );
    const jobsAfterFailure = await db.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM job_queue WHERE payload->>'commitSha' = $1`, [newSha],
    );
    expect(branchAfterFailure.rows).toEqual([{ commit_sha: oldSha }]);
    expect(prAfterFailure.rows).toEqual([{ head_sha: oldSha }]);
    expect(jobsAfterFailure.rows[0]?.count).toBe(0);

    const replay = await serverFetch(`${BASE}/internal/hooks/post-receive`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Forge-Hook-Token": HOOK_TOKEN },
      body: JSON.stringify({ org: "acme2", repo: "fresh", updates: [{ old: oldSha, new: newSha, ref: "refs/heads/i1-health" }] }),
    });
    expect(replay.status).toBe(200);
    const branchAfterReplay = await db.query<{ commit_sha: string }>(
      `SELECT commit_sha FROM branches WHERE name = 'i1-health' AND repo_id = (SELECT id FROM repositories WHERE name = 'fresh')`,
    );
    const prAfterReplay = await db.query<{ head_sha: string }>(
      `SELECT head_sha FROM pull_requests WHERE id = $1`, [pr.rows[0]!.id],
    );
    const reviewJobsAfter = await db.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM job_queue WHERE queue = 'pr_review' AND payload->>'prId' = $1`,
      [String(pr.rows[0]!.id)],
    );
    const previewJobs = await db.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM job_queue WHERE queue = 'preview_build' AND payload->>'commitSha' = $1`, [newSha],
    );
    const indexJobs = await db.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM job_queue WHERE queue = 'semantic_index' AND payload->>'commitSha' = $1`, [newSha],
    );
    expect(branchAfterReplay.rows).toEqual([{ commit_sha: newSha }]);
    expect(prAfterReplay.rows).toEqual([{ head_sha: newSha }]);
    expect(reviewJobsAfter.rows[0]?.count).toBe((reviewJobsBefore.rows[0]?.count ?? 0) + 1);
    expect(previewJobs.rows[0]?.count).toBe(1);
    expect(indexJobs.rows[0]?.count).toBe(1);
  });

  it("repairs a ref after the server crashes before post-receive database sync", async () => {
    const branch = await db.query<{ commit_sha: string }>(
      `SELECT commit_sha FROM branches WHERE name = 'i1-health' AND repo_id = (SELECT id FROM repositories WHERE name = 'fresh')`,
    );
    const pullRequest = await db.query<{ id: number; number: number; head_sha: string }>(
      `SELECT id, number, head_sha FROM pull_requests WHERE head_branch = 'i1-health' AND status = 'open'`,
    );
    const repo = await db.query<{ id: number }>(
      `SELECT id FROM repositories WHERE name = 'fresh' AND org_id = (SELECT id FROM organizations WHERE slug = 'acme2')`,
    );
    expect(branch.rows).toHaveLength(1);
    expect(pullRequest.rows).toHaveLength(1);
    expect(repo.rows).toHaveLength(1);

    const oldSha = branch.rows[0]!.commit_sha;
    const gitDir = path.join(DATA, "repos", "acme2", "fresh.git");
    const tree = (await git(["--git-dir", gitDir, "rev-parse", `${oldSha}^{tree}`])).stdout.trim();
    const newSha = (await git([
      "--git-dir", gitDir,
      "-c", "user.name=Crash Recovery Test",
      "-c", "user.email=crash-recovery@corp.dev",
      "commit-tree", tree, "-p", oldSha, "-m", "Crash before database sync",
    ])).stdout.trim();
    await git(["--git-dir", gitDir, "update-ref", "refs/heads/i1-health", newSha, oldSha]);

    const jobsBefore = await db.query<{ reviews: number; previews: number; indexes: number }>(`
      SELECT
        count(*) FILTER (WHERE queue = 'pr_review' AND payload->>'prId' = $1)::int AS reviews,
        count(*) FILTER (WHERE queue = 'preview_build' AND payload->>'commitSha' = $2)::int AS previews,
        count(*) FILTER (WHERE queue = 'semantic_index' AND payload->>'branch' = 'i1-health' AND payload->>'commitSha' = $2)::int AS indexes
      FROM job_queue
    `, [String(pullRequest.rows[0]!.id), newSha]);

    const crashedServer = server;
    if (!crashedServer?.pid) throw new Error("Git-flow server was not running before crash simulation");
    const exited = new Promise<void>((resolve) => {
      if (crashedServer.exitCode !== null || crashedServer.signalCode !== null) resolve();
      else crashedServer.once("exit", () => resolve());
    });
    process.kill(-crashedServer.pid, "SIGKILL");
    await exited;
    await stopTestServer(crashedServer);
    server = null;

    await startGitFlowServer();

    const deadline = Date.now() + 30_000;
    let recovered = false;
    while (Date.now() < deadline) {
      const [branchAfter, pullRequestAfter] = await Promise.all([
        db.query<{ commit_sha: string }>(
          `SELECT commit_sha FROM branches WHERE name = 'i1-health' AND repo_id = $1`, [repo.rows[0]!.id],
        ),
        db.query<{ head_sha: string }>(
          `SELECT head_sha FROM pull_requests WHERE id = $1`, [pullRequest.rows[0]!.id],
        ),
      ]);
      if (branchAfter.rows[0]?.commit_sha === newSha && pullRequestAfter.rows[0]?.head_sha === newSha) {
        recovered = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    expect(recovered).toBe(true);

    const importedCommit = await db.query<{ sha: string }>(
      `SELECT sha FROM commits WHERE repo_id = $1 AND sha = $2`, [repo.rows[0]!.id, newSha],
    );
    expect(importedCommit.rows).toEqual([{ sha: newSha }]);
    const jobsAfterStartup = await db.query<{ reviews: number; previews: number; indexes: number }>(`
      SELECT
        count(*) FILTER (WHERE queue = 'pr_review' AND payload->>'prId' = $1)::int AS reviews,
        count(*) FILTER (WHERE queue = 'preview_build' AND payload->>'commitSha' = $2)::int AS previews,
        count(*) FILTER (WHERE queue = 'semantic_index' AND payload->>'branch' = 'i1-health' AND payload->>'commitSha' = $2)::int AS indexes
      FROM job_queue
    `, [String(pullRequest.rows[0]!.id), newSha]);
    expect(jobsAfterStartup.rows[0]).toEqual({
      reviews: jobsBefore.rows[0]!.reviews + 1,
      previews: 1,
      indexes: 1,
    });

    const previousDatabaseUrl = process.env.DATABASE_URL;
    const previousStorageRoot = process.env.FORGE_STORAGE_ROOT;
    process.env.DATABASE_URL = testDbDsn(TEST_DB);
    process.env.FORGE_STORAGE_ROOT = DATA;
    try {
      const { reconcileRepositoryBranches } = await import("@forge/jobs");
      expect(await reconcileRepositoryBranches("acme2", "fresh")).toEqual({ ok: true, handled: 0 });
    } finally {
      if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = previousDatabaseUrl;
      if (previousStorageRoot === undefined) delete process.env.FORGE_STORAGE_ROOT;
      else process.env.FORGE_STORAGE_ROOT = previousStorageRoot;
    }
    const jobsAfterNoopRepair = await db.query<{ reviews: number; previews: number; indexes: number }>(`
      SELECT
        count(*) FILTER (WHERE queue = 'pr_review' AND payload->>'prId' = $1)::int AS reviews,
        count(*) FILTER (WHERE queue = 'preview_build' AND payload->>'commitSha' = $2)::int AS previews,
        count(*) FILTER (WHERE queue = 'semantic_index' AND payload->>'branch' = 'i1-health' AND payload->>'commitSha' = $2)::int AS indexes
      FROM job_queue
    `, [String(pullRequest.rows[0]!.id), newSha]);
    expect(jobsAfterNoopRepair.rows).toEqual(jobsAfterStartup.rows);
    const stablePullRequest = await db.query<{ id: number; number: number; head_sha: string }>(
      `SELECT id, number, head_sha FROM pull_requests WHERE head_branch = 'i1-health' AND status = 'open'`,
    );
    expect(stablePullRequest.rows).toEqual([{ ...pullRequest.rows[0]!, head_sha: newSha }]);
  });

  it("rebuilds missing branch rows from Git refs and removes stale rows", async () => {
    const branch = await db.query<{ commit_sha: string; repo_id: number }>(
      `SELECT b.commit_sha, b.repo_id FROM branches b JOIN repositories r ON r.id = b.repo_id
       JOIN organizations o ON o.id = r.org_id WHERE o.slug = 'acme2' AND r.name = 'fresh' AND b.name = 'i1-health'`,
    );
    expect(branch.rows).toHaveLength(1);
    const sha = branch.rows[0]!.commit_sha;
    const repoId = branch.rows[0]!.repo_id;
    const gitDir = path.join(DATA, "repos", "acme2", "fresh.git");
    await git(["--git-dir", gitDir, "update-ref", "refs/heads/recovered-missed", sha]);
    await db.query(
      `INSERT INTO branches (repo_id, name, commit_sha) VALUES ($1, 'deleted-missed', $2)`,
      [repoId, sha],
    );

    const previousDatabaseUrl = process.env.DATABASE_URL;
    const previousStorageRoot = process.env.FORGE_STORAGE_ROOT;
    process.env.DATABASE_URL = testDbDsn(TEST_DB);
    process.env.FORGE_STORAGE_ROOT = DATA;
    try {
      const { reconcileRepositoryBranches } = await import("@forge/jobs");
      const repaired = await reconcileRepositoryBranches("acme2", "fresh");
      expect(repaired.handled).toBe(2);
      const rows = await db.query<{ name: string; commit_sha: string }>(
        `SELECT name, commit_sha FROM branches WHERE repo_id = $1 AND name IN ('recovered-missed', 'deleted-missed') ORDER BY name`,
        [repoId],
      );
      expect(rows.rows).toEqual([{ name: "recovered-missed", commit_sha: sha }]);
      const indexed = await db.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM job_queue WHERE queue = 'semantic_index'
         AND payload->>'branch' = 'recovered-missed' AND payload->>'commitSha' = $1`,
        [sha],
      );
      expect(indexed.rows[0]?.count).toBe(1);

      const unchanged = await reconcileRepositoryBranches("acme2", "fresh");
      expect(unchanged.handled).toBe(0);
      const indexedAfter = await db.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM job_queue WHERE queue = 'semantic_index'
         AND payload->>'branch' = 'recovered-missed' AND payload->>'commitSha' = $1`,
        [sha],
      );
      expect(indexedAfter.rows[0]?.count).toBe(1);
    } finally {
      if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = previousDatabaseUrl;
      if (previousStorageRoot === undefined) delete process.env.FORGE_STORAGE_ROOT;
      else process.env.FORGE_STORAGE_ROOT = previousStorageRoot;
    }
  });

  it("keeps branch and pull request tips current when an older push callback arrives late", async () => {
    const branch = await db.query<{ commit_sha: string }>(
      `SELECT commit_sha FROM branches WHERE name = 'i1-health' AND repo_id = (SELECT id FROM repositories WHERE name = 'fresh')`,
    );
    const pullRequest = await db.query<{ head_sha: string }>(
      `SELECT head_sha FROM pull_requests WHERE head_branch = 'i1-health' AND status = 'open'`,
    );
    expect(branch.rows).toHaveLength(1);
    expect(pullRequest.rows).toHaveLength(1);

    const liveSha = branch.rows[0]!.commit_sha;
    const olderSha = (await git(["rev-parse", "main"], { cwd: freshDir })).stdout.trim();
    expect(olderSha).not.toBe(liveSha);
    expect(pullRequest.rows[0]!.head_sha).toBe(liveSha);

    const jobsBefore = await db.query<{ queue: string; count: number }>(
      `SELECT queue, count(*)::int AS count FROM job_queue
       WHERE queue IN ('pr_review', 'preview_build', 'semantic_index') GROUP BY queue ORDER BY queue`,
    );
    const staleCallback = await serverFetch(`${BASE}/internal/hooks/post-receive`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Forge-Hook-Token": HOOK_TOKEN },
      body: JSON.stringify({
        org: "acme2",
        repo: "fresh",
        updates: [{ old: "0".repeat(40), new: olderSha, ref: "refs/heads/i1-health" }],
      }),
    });
    expect(staleCallback.status).toBe(200);

    const branchAfter = await db.query<{ commit_sha: string }>(
      `SELECT commit_sha FROM branches WHERE name = 'i1-health' AND repo_id = (SELECT id FROM repositories WHERE name = 'fresh')`,
    );
    const pullRequestAfter = await db.query<{ head_sha: string }>(
      `SELECT head_sha FROM pull_requests WHERE head_branch = 'i1-health' AND status = 'open'`,
    );
    const jobsAfter = await db.query<{ queue: string; count: number }>(
      `SELECT queue, count(*)::int AS count FROM job_queue
       WHERE queue IN ('pr_review', 'preview_build', 'semantic_index') GROUP BY queue ORDER BY queue`,
    );
    expect(branchAfter.rows[0]?.commit_sha).toBe(liveSha);
    expect(pullRequestAfter.rows[0]?.head_sha).toBe(liveSha);
    expect(jobsAfter.rows).toEqual(jobsBefore.rows);
  });

  it("serializes same-branch reconciliation across database connections", async () => {
    const previousDatabaseUrl = process.env.DATABASE_URL;
    process.env.DATABASE_URL = testDbDsn(TEST_DB);
    const { db: lockDb, withAdvisoryLock } = await import("@forge/db");
    try {
      let active = 0;
      let maxActive = 0;
      const lockKey = `post-receive-test:${process.pid}:${Date.now()}`;
      await Promise.all(Array.from({ length: 25 }, () => withAdvisoryLock(0x464f5247, lockKey, async () => {
        active++;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 35));
        active--;
      })));
      expect(maxActive).toBe(1);
    } finally {
      await lockDb.$client.end();
      if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = previousDatabaseUrl;
    }
  });

  it("rejects pushes without credentials (no keychain replay)", async () => {
    await git(["checkout", "-q", "-b", "evil"], { cwd: freshDir });
    await git(["-c", "user.name=T", "-c", "user.email=t@t", "commit", "--allow-empty", "-q", "-m", "evil"], { cwd: freshDir });
    await expect(
      git(["-c", "credential.helper=", "push", `${BASE}/git/acme2/fresh.git`, "HEAD:evil"], { cwd: freshDir }),
    ).rejects.toThrow();
  });

  it("manually opens a PR from an arbitrary branch (not intent-named)", async () => {
    // Push a plain feature branch with a commit.
    await git(["checkout", "-q", "-b", "feature-plain"], { cwd: freshDir });
    await exec("bash", ["-c", `echo 'export const plain = 1;' > ${freshDir}/plain.ts`]);
    await writeFile(path.join(freshDir, "package.json"), JSON.stringify({
      name: "fresh-live-preview",
      version: "1.0.0",
      scripts: { start: "node server.js" },
    }));
    await writeFile(path.join(freshDir, "server.js"), `
      const http = require("node:http");
      http.createServer((_req, res) => res.end("forge-live-preview-ready"))
        .listen(Number(process.env.PORT || 3000), process.env.HOST || "0.0.0.0");
    `);
    await git(["add", "."], { cwd: freshDir });
    await git(["-c", "user.name=T", "-c", "user.email=t@t", "commit", "-q", "-m", "feat: plain branch"], { cwd: freshDir });
    await git(["push", "-q", `http://ada:${pat}@localhost:${PORT}/git/acme2/fresh.git`, "HEAD:feature-plain"], { cwd: freshDir });

    const branchOptions = await sfetch(`/api/acme2/fresh/pulls/new`);
    expect(branchOptions.ok).toBe(true);
    const branchOptionsBody = await branchOptions.json() as { defaultBranch: string; headBranch: string; branchCount: number; branches?: string[] };
    expect(branchOptionsBody.defaultBranch).toBe("main");
    expect(branchOptionsBody.branchCount).toBeGreaterThan(1);
    expect(branchOptionsBody).not.toHaveProperty("branches");

    // Open a manual PR via the new endpoint (session-authenticated).
    const res = await sfetch(`/api/acme2/fresh/pulls/new`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ head: "feature-plain", base: "main", title: "Plain feature" }),
    });
    const data = (await res.json()) as { ok: boolean; number: number };
    expect(res.ok).toBe(true);
    expect(data.number).toBeGreaterThan(1);

    // Duplicate open is rejected with 409.
    const dupe = await sfetch(`/api/acme2/fresh/pulls/new`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ head: "feature-plain", base: "main" }),
    });
    expect(dupe.status).toBe(409);

    // Wait for this PR's jobs specifically; earlier replay-recovery cases
    // may have added unrelated jobs to the same queues.
    const manualPr = await db.query<{ id: number }>(
      `SELECT id FROM pull_requests WHERE number = $1 AND repo_id = (SELECT id FROM repositories WHERE name = 'fresh')`,
      [data.number],
    );
    expect(manualPr.rows).toHaveLength(1);
    await waitForPrJob("pr_review", manualPr.rows[0]!.id);
    await waitForPrJob("preview_build", manualPr.rows[0]!.id, 190_000);

    const previews = await db.query<{ id: number; status: string; url: string | null; expires_at: Date | null; build_log: unknown }>(
      `SELECT id, status, url, expires_at, build_log FROM previews WHERE pr_id = $1 ORDER BY id DESC LIMIT 1`,
      [manualPr.rows[0]!.id],
    );
    expect(previews.rows).toHaveLength(1);
    const preview = previews.rows[0]!;

    if (!LIVE_PREVIEW_DOCKER_AVAILABLE) {
      expect(preview.status).toBe("failed");
      expect(preview.url).toBeNull();
      return;
    }

    try {
      expect(preview.status, JSON.stringify(preview.build_log)).toBe("running");
      expect(preview.url !== null).toBe(true);
      expect(preview.expires_at !== null && preview.expires_at.getTime() > Date.now()).toBe(true);
      const previewUrl = new URL(preview.url!);
      expect(previewUrl.searchParams.has("access")).toBe(true);

      const grant = await fetch(previewUrl, { redirect: "manual" });
      expect(grant.status).toBe(303);
      expect(grant.headers.get("location")).toBe("/");
      const previewCookie = (grant.headers.get("set-cookie") ?? "").split(";")[0]!;
      expect(previewCookie.startsWith(`forge_preview_${preview.id}_access=`)).toBe(true);
      const page = await fetch(new URL("/", previewUrl), { headers: { cookie: previewCookie } });
      expect(page.status).toBe(200);
      expect(await page.text()).toContain("forge-live-preview-ready");

      const prPage = await sfetch(`/acme2/fresh/pulls/${data.number}`);
      const prHtml = await prPage.text();
      expect(prHtml.includes("Live preview")).toBe(true);
      expect(prHtml.includes("Open live preview")).toBe(true);
      expect(prHtml.includes("Expires")).toBe(true);
    } finally {
      await stopDockerPreview(preview.id);
      await db.query(`UPDATE previews SET status = 'exited', url = NULL, expires_at = NULL, finished_at = now() WHERE id = $1`, [preview.id]);
    }

    const stoppedPreviewPage = await sfetch(`/acme2/fresh/pulls/${data.number}`);
    const stoppedPreviewHtml = await stoppedPreviewPage.text();
    expect(stoppedPreviewHtml.includes("This live preview is no longer running.")).toBe(true);
  }, 300_000);

  it("rejects a manual PR with no diff (head == base)", async () => {
    const res = await sfetch(`/api/acme2/fresh/pulls/new`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ head: "main", base: "main" }),
    });
    expect(res.status).toBe(400);
  });

  it("rejects a manual PR head that is not a branch ref", async () => {
    const res = await sfetch(`/api/acme2/fresh/pulls/new`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ head: "missing-branch", base: "main" }),
    });
    expect(res.status).toBe(404);
    expect((await res.json() as { error: string }).error).toContain("head branch not found");
  });
});

describe("merge", () => {
  it("blocks merge into protected main without approval", async () => {
    const rows = (await db.query<{ number: number }>(`SELECT number FROM pull_requests ORDER BY id LIMIT 1`)).rows;
    const num = rows[0]!.number;
    const res = await sfetch(`/acme2/fresh/pulls/${num}/merge`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ strategy: "squash" }),
    });
    expect(res.status).toBe(403);
    const data = (await res.json()) as { error?: string };
    expect(data.error).toMatch(/approving review/);
  });

  it("second user approves; author self-approval rejected; merge proceeds", async () => {
    // Use the manual PR (feature-plain, authored by ada) — the auto-PR has a null author.
    const rows = (await db.query<{ number: number }>(`SELECT number FROM pull_requests WHERE head_branch='feature-plain'`)).rows;
    const num = rows[0]!.number;

    // Author cannot approve their own PR.
    const self = await sfetch(`/api/acme2/fresh/pulls/${num}/approvals`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ state: "approved" }),
    });
    expect(self.status).toBe(403);

    // A second user registers, is added to the org, and approves.
    const reg = await serverFetch(`${BASE}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "grace@acme.dev", name: "Grace Hopper", handle: "grace", password: "longpassword1" }),
    });
    const graceCookie = (reg.headers.get("set-cookie") ?? "").split(";")[0]!;
    await db.query(
      `INSERT INTO org_members (org_id, user_id, role)
       SELECT o.id, u.id, 'write' FROM organizations o, users u
       WHERE o.slug='acme2' AND u.handle='grace'`,
    );

      const approve = await serverFetch(`${BASE}/api/acme2/fresh/pulls/${num}/approvals`, {
      method: "POST",
      headers: { "Content-Type": "application/json", cookie: graceCookie },
      body: JSON.stringify({ state: "approved" }),
    });
    expect(approve.ok).toBe(true);

    // Merge now goes through.
    const res = await sfetch(`/acme2/fresh/pulls/${num}/merge`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ strategy: "squash" }),
    });
    const data = (await res.json()) as { ok: boolean; merged?: string };
    expect(data.ok).toBe(true);
    expect(data.merged).toMatch(/^[0-9a-f]{40}$/);

    const pr = await db.query(`SELECT status FROM pull_requests WHERE number = ${num}`);
    expect(pr.rows[0]).toEqual({ status: "merged" });
  });
});

describe("semantic index + Q&A", () => {
  it("indexes pushed code and answers with citations", async () => {
    await waitJobCount("semantic_index", 3); // main + i1-health (+ merge re-index of main)
    const branchesRes = await sfetch(`/api/acme2/fresh/branches`);
    const branchList = (await branchesRes.json()) as { branches: string[]; defaultBranch: string };
    expect(branchesRes.ok).toBe(true);
    expect(branchList.defaultBranch).toBe("main");
    expect(branchList.branches).toEqual(expect.arrayContaining(["main", "i1-health"]));
    const emb = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM embeddings`);
    expect((emb.rows[0] as { n: number }).n).toBeGreaterThan(0);

    const res = await serverFetch(`${BASE}/api/acme2/fresh/ask`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ question: "where is health defined?", branch: "i1-health" }),
    });
    const qa = (await res.json()) as { answer: string; mode: string; citations: Array<{ path: string }> };
    expect(qa.citations.length).toBeGreaterThan(0);
    expect(qa.citations.some((c) => c.path.includes("health"))).toBe(true);
    expect(qa.mode).toBe("heuristic");

    const statusRes = await sfetch(`/api/acme2/fresh/index?branch=i1-health`);
    const indexStatus = (await statusRes.json()) as {
      status: string;
      currentCommitSha: string | null;
      indexedCommitSha: string | null;
      provider: string | null;
      model: string | null;
      dimension: number | null;
      canRebuild: boolean;
    };
    expect(statusRes.ok).toBe(true);
    expect(indexStatus.status).toBe("ready");
    expect(indexStatus.currentCommitSha).toBe(indexStatus.indexedCommitSha);
    expect(indexStatus.provider).toBe("Local hashing");
    expect(indexStatus.model).toBe("local-hash-v1");
    expect(indexStatus.dimension).toBe(256);
    expect(indexStatus.canRebuild).toBe(true);

    await db.query(`UPDATE embedding_indexes SET status='failed', error='provider response with internal details' WHERE repo_id=(SELECT id FROM repositories WHERE name='fresh') AND branch='i1-health'`);
    const failedStatusRes = await sfetch(`/api/acme2/fresh/index?branch=i1-health`);
    const failedStatus = (await failedStatusRes.json()) as { status: string; failureReason?: string | null };
    expect(failedStatus.status).toBe("failed");
    expect(failedStatus.failureReason).toBe("Check worker logs and embedding provider settings, then retry the index.");
    expect(JSON.stringify(failedStatus)).not.toContain("provider response with internal details");

    const retry = await sfetch(`/api/acme2/fresh/index`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ branch: "i1-health" }),
    });
    expect(retry.status).toBe(202);
    await waitForIndexReady("fresh", "i1-health");

    await db.query(`UPDATE embedding_indexes SET status='ready', provider_key='legacy-model-dimension', model='different-model', dimension=128 WHERE repo_id=(SELECT id FROM repositories WHERE name='fresh') AND branch='i1-health'`);
    const providerStaleStatus = await sfetch(`/api/acme2/fresh/index?branch=i1-health`);
    const providerStale = (await providerStaleStatus.json()) as { status: string; providerMatches: boolean; failureReason?: string | null };
    expect(providerStale.status).toBe("stale");
    expect(providerStale.providerMatches).toBe(false);
    expect(providerStale.failureReason).toBeNull();
    const staleAsk = await sfetch(`/api/acme2/fresh/ask`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ question: "where is health defined?", branch: "i1-health" }),
    });
    const staleBody = (await staleAsk.json()) as { needsReindex?: boolean; status?: string };
    expect(staleAsk.status).toBe(409);
    expect(staleBody.needsReindex).toBe(true);
    expect(staleBody.status).toBe("stale");

    const incompatibleSearch = await sfetch(`/api/search`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ q: "health" }),
    });
    expect(incompatibleSearch.ok).toBe(true);
    const incompatibleSearchBody = (await incompatibleSearch.json()) as { results: Array<{ repo: string; branch: string }> };
    expect(incompatibleSearchBody.results.some((hit) => hit.repo === "acme2/fresh" && hit.branch === "i1-health")).toBe(false);

    const rebuild = await sfetch(`/api/acme2/fresh/index`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ branch: "i1-health" }),
    });
    expect(rebuild.status).toBe(202);
    await waitForIndexReady("fresh", "i1-health");
    const rebuiltStatus = await sfetch(`/api/acme2/fresh/index?branch=i1-health`);
    expect(((await rebuiltStatus.json()) as { status: string }).status).toBe("ready");

    await db.query(`UPDATE embeddings SET embedding = array_fill('NaN'::real, ARRAY[256]) WHERE id = (
      SELECT id FROM embeddings WHERE repo_id=(SELECT id FROM repositories WHERE name='fresh') AND branch='i1-health' LIMIT 1
    )`);
    const malformedAsk = await sfetch(`/api/acme2/fresh/ask`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ question: "where is health defined?", branch: "i1-health" }),
    });
    const malformedBody = (await malformedAsk.json()) as { error?: string; needsReindex?: boolean; status?: string };
    expect(malformedAsk.status).toBe(409);
    expect(malformedBody).toMatchObject({
      error: "the semantic index contains invalid data; rebuild this branch's index",
      needsReindex: true,
      status: "stale",
    });

    const repairedIndex = await sfetch(`/api/acme2/fresh/index`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ branch: "i1-health" }),
    });
    expect(repairedIndex.status).toBe(202);
    await waitForIndexReady("fresh", "i1-health");
    const repairedAsk = await sfetch(`/api/acme2/fresh/ask`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ question: "where is health defined?", branch: "i1-health" }),
    });
    expect(repairedAsk.ok).toBe(true);
    expect(((await repairedAsk.json()) as { citations: Array<{ path: string }> }).citations.length).toBeGreaterThan(0);

    const search = await serverFetch(`${BASE}/api/search`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ q: "health" }),
    });
    const searchBody = (await search.json()) as { results: Array<{ repo: string; path: string; branch: string }> };
    expect(search.ok).toBe(true);
    expect(searchBody.results.some((hit) => hit.repo === "acme2/fresh" && hit.path.includes("health") && hit.branch === "i1-health")).toBe(true);
  });
});
