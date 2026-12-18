import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runSandboxPreview, stopDockerPreview, reapDockerPreviews, dockerSandboxAvailable } from "@forge/sandbox";

const exec = promisify(execFile);
const dockerEnv = { ...process.env };
delete dockerEnv.DOCKER_HOST;
delete dockerEnv.DOCKER_CONTEXT;
delete dockerEnv.DOCKER_TLS;
delete dockerEnv.DOCKER_TLS_VERIFY;
delete dockerEnv.DOCKER_CERT_PATH;
const docker = (args: string[]) => exec("docker", ["--host=unix:///var/run/docker.sock", ...args], { env: dockerEnv });
const dockerAvailable = await dockerSandboxAvailable();
const previewEnvKeys = [
  "FORGE_STORAGE_ROOT",
  "FORGE_PREVIEW_BIND",
  "FORGE_PREVIEW_DOCKER_WORK_ROOT",
  "FORGE_PREVIEW_EXTERNAL_URL",
  "FORGE_PREVIEW_PROTOCOL",
  "FORGE_PREVIEW_PUBLIC_HOST",
  "FORGE_PREVIEW_TLS_CERT",
  "FORGE_PREVIEW_TLS_KEY",
  "FORGE_PREVIEW_WORK_ROOT",
] as const;
const originalEnv = new Map(previewEnvKeys.map((key) => [key, process.env[key]]));

afterEach(() => {
  for (const key of previewEnvKeys) {
    const value = originalEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

async function createRepository(root: string): Promise<{ gitDir: string; commitSha: string }> {
  const workDir = path.join(root, "work");
  const gitDir = path.join(root, "repo.git");
  await mkdir(workDir, { recursive: true });
  await writeFile(path.join(workDir, "package.json"), JSON.stringify({
    name: "isolated-preview-fixture",
    version: "1.0.0",
    scripts: { start: "node server.js" },
  }));
  await writeFile(path.join(workDir, "server.js"), `
    const http = require("node:http");
    const server = http.createServer(async (req, res) => {
      if (req.url === "/egress") {
        try {
          await fetch("https://example.com", { signal: AbortSignal.timeout(1500) });
          res.end("egress-open");
        } catch {
          res.end("egress-blocked");
        }
        return;
      }
      if (req.url === "/cookies") {
        res.setHeader("Set-Cookie", ["forge_session=attacker; Path=/", "app_session=isolated; Path=/; HttpOnly"]);
        res.end(req.headers.cookie || "no-cookie");
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end("<h1>preview-ready</h1>");
    });
    server.listen(Number(process.env.PORT || 3000), process.env.HOST || "127.0.0.1");
  `);
  await exec("git", ["init", "--quiet", workDir]);
  await exec("git", ["-C", workDir, "config", "user.name", "Forge preview test"]);
  await exec("git", ["-C", workDir, "config", "user.email", "preview-test@example.invalid"]);
  await exec("git", ["-C", workDir, "add", "package.json", "server.js"]);
  await exec("git", ["-C", workDir, "commit", "--quiet", "-m", "preview fixture"]);
  await exec("git", ["init", "--bare", "--quiet", gitDir]);
  await exec("git", ["-C", workDir, "remote", "add", "origin", gitDir]);
  await exec("git", ["-C", workDir, "push", "--quiet", "origin", "HEAD:refs/heads/main"]);
  const { stdout } = await exec("git", ["-C", workDir, "rev-parse", "HEAD"]);
  return { gitDir, commitSha: stdout.trim() };
}

describe("isolated Docker live preview", () => {
  it.skipIf(!dockerAvailable)("isolates preview tokens and cookies, expires access, blocks egress, and reaps runtimes", async () => {
    const temp = await mkdtemp(path.join(tmpdir(), "forge-live-preview-"));
    const previewId = Math.floor(Date.now() % 1_000_000_000) + 1;
    const secondPreviewId = previewId + 1;
    const expiryPreviewId = previewId + 2;
    const { gitDir, commitSha } = await createRepository(temp);
    const hostWorkRoot = path.join(temp, "docker-visible-work");
    const containerWorkRoot = path.join(temp, "forge-container-work");
    await mkdir(hostWorkRoot, { recursive: true });
    await symlink(hostWorkRoot, containerWorkRoot, "dir");
    process.env.FORGE_STORAGE_ROOT = path.join(temp, "storage");
    process.env.FORGE_PREVIEW_WORK_ROOT = containerWorkRoot;
    process.env.FORGE_PREVIEW_DOCKER_WORK_ROOT = hostWorkRoot;
    process.env.FORGE_PREVIEW_BIND = "127.0.0.1";
    process.env.FORGE_PREVIEW_EXTERNAL_URL = "http://127.0.0.1:3000";
    process.env.FORGE_PREVIEW_PROTOCOL = "http";
    const logs: string[] = [];
    // Keep the isolation runtimes alive through setup; expiry is exercised by
    // a short-lived third runtime after those assertions complete.
    const previewTtlMs = 180_000;
    let secondPreviewUrl: string | undefined;
    let secondPreviewAccessCookie: string | undefined;

    try {
      const preview = await runSandboxPreview({
        gitDir,
        commitSha,
        previewId,
        ttlMs: previewTtlMs,
        onLog: (line) => logs.push(line),
      });
      if (!preview.ok || !preview.url) {
        throw new Error(`preview start failed: ${preview.output}\n${logs.join("\n")}`);
      }
      expect(preview.adapter).toBe("docker");
      expect(preview.expiresAt!.getTime()).toBeGreaterThan(Date.now());
      expect(preview.tokenHash).toMatch(/^[0-9a-f]{64}$/);

      const wrongUrl = new URL(preview.url);
      wrongUrl.searchParams.set("access", "x".repeat(43));
      const wrongToken = await fetch(wrongUrl, { redirect: "manual" });
      expect(wrongToken.status).toBe(401);

      const grant = await fetch(preview.url, { redirect: "manual" });
      expect(grant.status).toBe(303);
      expect(grant.headers.get("location")).toBe("/");
      const accessCookie = (grant.headers.get("set-cookie") ?? "").split(";")[0]!;
      expect(accessCookie).toMatch(new RegExp(`^forge_preview_${previewId}_access=`));
      expect(grant.headers.get("set-cookie")).toContain("HttpOnly");

      const rootUrl = new URL("/", preview.url);
      const privateAccess = await fetch(rootUrl);
      expect(privateAccess.status).toBe(401);
      const page = await fetch(rootUrl, { headers: { cookie: accessCookie } });
      expect(page.status).toBe(200);
      expect(await page.text()).toContain("preview-ready");

      const egress = await fetch(new URL("/egress", preview.url), { headers: { cookie: accessCookie } });
      expect(await egress.text()).toBe("egress-blocked");

      const cookiesResponse = await fetch(new URL("/cookies", preview.url), { headers: { cookie: accessCookie } });
      const appSetCookie = cookiesResponse.headers.get("set-cookie") ?? "";
      expect(appSetCookie).not.toContain("forge_session");
      expect(appSetCookie).toContain(`forge_preview_${previewId}_app_session=isolated`);
      expect(await cookiesResponse.text()).toBe("no-cookie");

      const secondPreview = await runSandboxPreview({
        gitDir,
        commitSha,
        previewId: secondPreviewId,
        ttlMs: previewTtlMs + 120_000,
        onLog: () => {},
      });
      if (!secondPreview.ok || !secondPreview.url) {
        throw new Error(`second preview start failed: ${secondPreview.output}`);
      }
      expect(secondPreview.tokenHash).not.toBe(preview.tokenHash);
      secondPreviewUrl = secondPreview.url;
      const secondGrant = await fetch(secondPreview.url, { redirect: "manual" });
      expect(secondGrant.status).toBe(303);
      secondPreviewAccessCookie = (secondGrant.headers.get("set-cookie") ?? "").split(";")[0]!;
      expect(secondPreviewAccessCookie.startsWith(`forge_preview_${secondPreviewId}_access=`)).toBe(true);

      const crossPreviewAccess = await fetch(new URL("/", secondPreview.url), {
        headers: { cookie: accessCookie },
      });
      expect(crossPreviewAccess.status).toBe(401);

      const sharedCookieJar = [
        accessCookie,
        secondPreviewAccessCookie,
        `forge_preview_${previewId}_app_session=first-app`,
        `forge_preview_${secondPreviewId}_app_session=second-app`,
      ].join("; ");
      const firstAppCookies = await fetch(new URL("/cookies", preview.url), { headers: { cookie: sharedCookieJar } });
      const secondAppCookies = await fetch(new URL("/cookies", secondPreview.url), { headers: { cookie: sharedCookieJar } });
      expect(await firstAppCookies.text()).toBe("app_session=first-app");
      expect(await secondAppCookies.text()).toBe("app_session=second-app");

      await reapDockerPreviews([previewId, secondPreviewId]);
      await docker(["inspect", preview.runtimeName!]);
      await docker(["inspect", secondPreview.runtimeName!]);

      const runtimeInspect = await docker(["inspect", "--format", "{{.HostConfig.Memory}} {{.HostConfig.PidsLimit}} {{.HostConfig.ReadonlyRootfs}} {{.HostConfig.NetworkMode}}", preview.runtimeName!]);
      expect(runtimeInspect.stdout.trim()).toBe(`1073741824 128 true forge-preview-net-${previewId}`);
      const runtimeMount = await docker(["inspect", "--format", '{{range .Mounts}}{{if eq .Destination "/work"}}{{.Type}} {{.RW}} {{.Name}}{{end}}{{end}}', preview.runtimeName!]);
      expect(runtimeMount.stdout.trim()).toBe(`volume true forge-preview-workspace-${previewId}`);
      const keeperInspect = await docker(["inspect", "--format", "{{.HostConfig.Memory}} {{.HostConfig.PidsLimit}} {{.HostConfig.ReadonlyRootfs}} {{.HostConfig.NetworkMode}}", preview.keeperName!]);
      expect(keeperInspect.stdout.trim()).toBe("33554432 8 true none");
      await expect(docker(["inspect", `forge-preview-builder-${previewId}`])).rejects.toThrow();
      const keeperMount = await docker(["inspect", "--format", '{{range .Mounts}}{{if eq .Destination "/work"}}{{.Type}} {{.RW}} {{.Name}}{{end}}{{end}}', preview.keeperName!]);
      expect(keeperMount.stdout.trim()).toBe(`volume false forge-preview-workspace-${previewId}`);
      const volumeInspect = await docker(["volume", "inspect", "--format", "{{.Driver}} {{.Options.type}} {{.Options.device}} {{.Options.o}}", preview.workspaceVolume!]);
      expect(volumeInspect.stdout.trim()).toBe("local tmpfs tmpfs size=512m,uid=1000,gid=1000,nosuid,nodev");
      const internal = await docker(["network", "inspect", "--format", "{{.Internal}}", preview.networkName!]);
      expect(internal.stdout.trim()).toBe("true");

      const expiryPreview = await runSandboxPreview({
        gitDir,
        commitSha,
        previewId: expiryPreviewId,
        ttlMs: 60_000,
        onLog: () => {},
      });
      if (!expiryPreview.ok || !expiryPreview.url) {
        throw new Error(`expiry preview start failed: ${expiryPreview.output}`);
      }
      const expiryGrant = await fetch(expiryPreview.url, { redirect: "manual" });
      expect(expiryGrant.status).toBe(303);
      expect(expiryGrant.headers.get("set-cookie")).toContain("HttpOnly");
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, expiryPreview.expiresAt!.getTime() - Date.now() + 50)));
      const expired = await fetch(expiryPreview.url, { redirect: "manual" });
      expect(expired.status).toBe(410);
      if (secondPreviewUrl && secondPreviewAccessCookie) {
        const secondStillLive = await fetch(new URL("/", secondPreviewUrl), {
          headers: { cookie: secondPreviewAccessCookie },
        });
        expect(secondStillLive.status).toBe(200);
      }

      await reapDockerPreviews([]);
      await expect(docker(["inspect", preview.runtimeName!])).rejects.toThrow();
    } finally {
      await stopDockerPreview(previewId);
      await stopDockerPreview(previewId + 1);
      await stopDockerPreview(expiryPreviewId);
      await rm(temp, { recursive: true, force: true });
    }
  }, 300_000);
});
