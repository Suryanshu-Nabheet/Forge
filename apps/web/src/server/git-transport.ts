// Git smart HTTP transport: bridges /git/* to `git http-backend` (CGI).
// Handles Basic auth (PAT), enforces repo scopes and org-membership policy.

import { spawn } from "node:child_process";
import { execFileSync } from "node:child_process";
import { accessSync } from "node:fs";
import path from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { and, eq } from "drizzle-orm";
import { db, verifyPat } from "@forge/db";
import { organizations, repositories, orgMembers } from "@forge/db";
import { roleCanRead, roleCanWrite } from "./role-policy";

const CANDIDATE_BACKENDS = [
  "/opt/homebrew/opt/git/libexec/git-core/git-http-backend",
  "/usr/local/libexec/git-core/git-http-backend",
  "/usr/local/opt/git/libexec/git-core/git-http-backend",
  "/usr/libexec/git-core/git-http-backend",
  "/usr/lib/git-core/git-http-backend",
];

function gitHttpBackendPath(): string {
  let execPath = "";
  try {
    execPath = execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim();
  } catch { /* fall back to common install paths */ }
  for (const p of [...(execPath ? [path.join(execPath, "git-http-backend")] : []), ...CANDIDATE_BACKENDS]) {
    try {
      accessSync(p);
      return p;
    } catch { /* try next */ }
  }
  return "/opt/homebrew/opt/git/libexec/git-core/git-http-backend";
}

const GIT_HTTP_BACKEND = gitHttpBackendPath();
const REPO_URL_RE = /^([a-z0-9][a-z0-9-]{0,38})\/([a-z0-9][a-z0-9_.-]{0,99})\.git(\/.*)?$/;

// Only these suffixes may follow /git/<org>/<repo>.git in a smart-HTTP URL.
// Anything else is rejected before it can reach git http-backend's PATH_INFO.
// Covers smart-HTTP endpoints plus the dumb-HTTP fallback paths (loose
// objects, packfiles) so degraded clients still work.
const GIT_REST_RE = /^\/(info\/refs|HEAD|git-upload-pack|git-receive-pack|objects\/info\/alternates|objects\/info\/http-alternates|objects\/info\/packs|objects\/pack\/[0-9a-f]{40}\.(pack|idx)|objects\/[0-9a-f]{2}\/[0-9a-f]{38})$/;

interface CgiOutputReader {
  pause(): unknown;
  resume(): unknown;
}

interface CgiOutputResponse {
  write(chunk: Buffer): boolean;
  once(event: "drain", listener: () => void): unknown;
}

interface CgiResponseState {
  headersDone: boolean;
  responseDone: boolean;
}

interface CgiFinalResponse {
  destroyed: boolean;
  writeHead(statusCode: number, headers: Record<string, string>): unknown;
  end(body?: string): unknown;
  destroy(): unknown;
}

interface CgiChildEvents {
  on(event: "error", listener: (error: Error) => void): unknown;
  on(event: "close", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
}

interface CgiDisconnectRequest {
  on(event: "aborted", listener: () => void): unknown;
}

interface CgiDisconnectResponse {
  writableEnded: boolean;
  on(event: "close", listener: () => void): unknown;
}

interface CgiKillableChild {
  kill(signal: "SIGKILL"): unknown;
}

/** Pause CGI output until the downstream HTTP response can accept more data. */
export function writeCgiBodyChunk(
  stdout: CgiOutputReader,
  res: CgiOutputResponse,
  chunk: Buffer,
): void {
  if (res.write(chunk)) return;
  stdout.pause();
  res.once("drain", () => stdout.resume());
}

/** End successful CGI responses, or fail them without leaking backend detail. */
export function finishCgiResponse(
  res: CgiFinalResponse,
  state: CgiResponseState,
  code: number | null,
): void {
  if (state.responseDone || res.destroyed) return;
  state.responseDone = true;

  if (code === 0 && state.headersDone) {
    res.end();
    return;
  }

  if (!state.headersDone) {
    res.writeHead(502, { "Content-Type": "text/plain" });
    res.end(code === 0 ? "git backend returned no response" : "git backend failed");
    return;
  }

  // Once Git protocol bytes have started, an error status or text body would
  // corrupt the stream; close the connection instead.
  res.destroy();
}

/** Finish only after the child and its stdio streams have closed. */
export function bindCgiBackendExitHandlers(
  child: CgiChildEvents,
  res: CgiFinalResponse,
  state: CgiResponseState,
): void {
  child.on("error", () => finishCgiResponse(res, state, null));
  child.on("close", (code) => finishCgiResponse(res, state, code));
}

/** Stop the CGI process once if the HTTP client disconnects mid-request. */
export function bindCgiClientDisconnectHandlers(
  req: CgiDisconnectRequest,
  res: CgiDisconnectResponse,
  child: CgiKillableChild,
  onDisconnect: () => void,
): void {
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    onDisconnect();
    child.kill("SIGKILL");
  };

  req.on("aborted", stop);
  res.on("close", () => {
    if (!res.writableEnded) stop();
  });
}

export interface GitAuthResult {
  userId: number | null;
  scopes: string[];
}

/** Extract Basic credentials or session token from a git request. */
async function authenticate(req: IncomingMessage): Promise<GitAuthResult> {
  const authz = req.headers.authorization ?? "";
  if (authz.startsWith("Basic ")) {
    const decoded = Buffer.from(authz.slice(6), "base64").toString();
    const idx = decoded.indexOf(":");
    const pass = idx === -1 ? "" : decoded.slice(idx + 1);
    const pat = await verifyPat(pass);
    if (pat) return { userId: pat.userId, scopes: pat.scopes };
    return { userId: null, scopes: [] };
  }
  return { userId: null, scopes: [] };
}

export function parseGitUrl(pathname: string): { orgSlug: string; repoName: string; rest: string } | null {
  // strip /git prefix
  if (!pathname.startsWith("/git/")) return null;
  const rest = pathname.slice("/git/".length);
  const m = REPO_URL_RE.exec(rest);
  if (!m) return null;
  const suffix = m[3] ?? "";
  // Whitelist the protocol endpoints; a bare repo URL (clone) is also fine.
  if (suffix !== "" && !GIT_REST_RE.test(suffix)) return null;
  return { orgSlug: m[1]!, repoName: m[2]!, rest: suffix };
}

interface RepoLookup {
  repoId: number;
  orgId: number;
  visibility: "public" | "private";
  ownerId: number;
}

async function lookupRepo(orgSlug: string, repoName: string): Promise<RepoLookup | null> {
  const rows = await db
    .select({
      repoId: repositories.id,
      orgId: repositories.orgId,
      visibility: repositories.visibility,
      ownerId: organizations.ownerId,
    })
    .from(repositories)
    .innerJoin(organizations, eq(organizations.id, repositories.orgId))
    .where(and(eq(organizations.slug, orgSlug), eq(repositories.name, repoName)))
    .limit(1);
  return rows[0] ?? null;
}

/**
 * Handle a git smart HTTP request. Returns false if the path is not a git path.
 */
export async function handleGitRequest(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  const url = new URL(req.url ?? "/", "http://localhost");
  const parsed = parseGitUrl(url.pathname);
  if (!parsed) return false;

  const repo = await lookupRepo(parsed.orgSlug, parsed.repoName);
  if (!repo) {
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("repository not found");
    return true;
  }

  const isPush = url.pathname.endsWith("/git-receive-pack") || url.searchParams.get("service") === "git-receive-pack";
  const auth = await authenticate(req);

  // Public repos: pulls OK without auth; pushes always require PAT.
  if (!auth.userId) {
    if (isPush || repo.visibility === "private") {
      res.setHeader("WWW-Authenticate", 'Basic realm="forge-git", charset="UTF-8"');
      res.writeHead(401, { "Content-Type": "text/plain" });
      res.end("authentication required");
      return true;
    }
  }

  const requiredScope = isPush ? "repo:write" : "repo:read";
  if (auth.userId && !auth.scopes.includes(requiredScope)) {
    res.writeHead(403, { "Content-Type": "text/plain" });
    res.end(`missing scope: ${requiredScope}`);
    return true;
  }

  // Private repos require any org role to read. Pushes to every repo require
  // the write or admin role, regardless of repository visibility.
  if (repo.visibility === "private" || isPush) {
    if (auth.userId === null) {
      res.setHeader("WWW-Authenticate", 'Basic realm="forge-git", charset="UTF-8"');
      res.writeHead(401, { "Content-Type": "text/plain" });
      res.end("authentication required");
      return true;
    }
    const member = await db
      .select({ role: orgMembers.role })
      .from(orgMembers)
      .where(and(eq(orgMembers.orgId, repo.orgId), eq(orgMembers.userId, auth.userId)))
      .limit(1);
    const isOwner = repo.ownerId === auth.userId;
    const role = isOwner ? "admin" : member[0]?.role ?? "none";
    if (isPush && !roleCanWrite(role)) {
      res.writeHead(403, { "Content-Type": "text/plain" });
      res.end("access denied: write access required");
      return true;
    }
    if (repo.visibility === "private" && !roleCanRead(role)) {
      res.writeHead(403, { "Content-Type": "text/plain" });
      res.end("access denied: not a member of this organization");
      return true;
    }
  }

  await pipeCgi(req, res, parsed, url, auth);
  return true;
}

/** Bridge the request to git http-backend as CGI. */
async function pipeCgi(
  req: IncomingMessage,
  res: ServerResponse,
  parsed: { orgSlug: string; repoName: string; rest: string },
  url: URL,
  auth: GitAuthResult,
): Promise<void> {
  // http-backend resolves repos as GIT_PROJECT_ROOT + PATH_INFO — so the
  // project root is the parent repos dir, and PATH_INFO carries org/repo.git.
  const { reposRoot } = await import("@forge/git");
  const reposDir = reposRoot();
  const env = {
    ...process.env,
    GIT_PROJECT_ROOT: reposDir,
    GIT_HTTP_EXPORT_ALL: "1",
    REQUEST_METHOD: req.method ?? "GET",
    PATH_INFO: `/${parsed.orgSlug}/${parsed.repoName}.git${parsed.rest}`,
    QUERY_STRING: url.searchParams.toString(),
    CONTENT_TYPE: req.headers["content-type"] ?? "",
    CONTENT_LENGTH: req.headers["content-length"] ?? "",
    HTTP_CONTENT_ENCODING: (req.headers["content-encoding"] ?? "") as string,
    REMOTE_USER: auth.userId ? `user-${auth.userId}` : "",
    REMOTE_ADDR: (req.socket.remoteAddress ?? "127.0.0.1") as string,
    SERVER_PROTOCOL: "HTTP/1.1",
    GATEWAY_INTERFACE: "CGI/1.1",
    REQUEST_URI: url.pathname + (url.search || ""),
    HTTP_ACCEPT: (req.headers.accept ?? "*/*") as string,
    // Git carries protocol v2 negotiation in this HTTP header. Only forward
    // the version we support, and clear any value inherited from the process.
    HTTP_GIT_PROTOCOL: req.headers["git-protocol"] === "version=2" ? "version=2" : "",
    // Never inherit the merge route's private protected-branch bypass marker.
    FORGE_ALLOW_PROTECTED_BRANCH_PUSH: "",
  };

  const child = spawn(GIT_HTTP_BACKEND, [], {
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });

  req.pipe(child.stdin);
  req.on("error", () => child.stdin.end());
  child.stdin.on("error", () => {/* client abort */});

  // Parse CGI response: headers then body. First chunk may contain partial headers.
  let headerBuf = Buffer.alloc(0);
  const responseState: CgiResponseState = { headersDone: false, responseDone: false };
  let status = 200;
  const responseHeaders: Record<string, string> = {};

  child.stdout.on("data", (chunk: Buffer) => {
    if (responseState.responseDone || res.destroyed || res.writableEnded) return;
    if (responseState.headersDone) {
      writeCgiBodyChunk(child.stdout, res, chunk);
      return;
    }
    headerBuf = Buffer.concat([headerBuf, chunk]);
    const sep = headerBuf.indexOf("\r\n\r\n");
    if (sep === -1) return;
    const headerText = headerBuf.subarray(0, sep).toString("latin1");
    for (const line of headerText.split("\r\n")) {
      const colon = line.indexOf(":");
      if (colon === -1) continue;
      const key = line.slice(0, colon).trim();
      const value = line.slice(colon + 1).trim();
      if (key.toLowerCase() === "status") {
        const m = /^(\d{3})/.exec(value);
        if (m) status = Number(m[1]);
      } else {
        responseHeaders[key] = value;
      }
    }
    res.writeHead(status, responseHeaders);
    const body = headerBuf.subarray(sep + 4);
    if (body.length) writeCgiBodyChunk(child.stdout, res, body);
    responseState.headersDone = true;
  });

  child.stdout.on("error", () => {
    child.kill("SIGKILL");
    finishCgiResponse(res, responseState, null);
  });

  child.stderr.on("data", () => {/* log only */});

  bindCgiBackendExitHandlers(child, res, responseState);
  bindCgiClientDisconnectHandlers(req, res, child, () => { responseState.responseDone = true; });
}
