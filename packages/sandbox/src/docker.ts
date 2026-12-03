// Docker sandbox adapter — used when `docker info` responds.
// Dependencies are fetched with lifecycle scripts disabled. The same
// container is disconnected from its network before repository build code runs.

import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, readFile, readdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import { extractArchive, sandboxDirFor } from "@forge/git";
import { scanNpmInstallSources, scanPackageJson, scanPnpmInstallSources } from "./scanner";
import { buildCompatibilityGuidance } from "./guidance";
import { revParse, catFileText } from "@forge/git";
import type { BuildSpec, BuildResult } from "./process";

const TIMEOUT_MS = 180_000;
const CPUS = "1.0";
const MEM = "1g";
const WORK_SIZE = "512m";
const INSTALL_STATUS_FILE = "/tmp/forge-install-status";
const BUILD_START_FILE = "/tmp/forge-build-start";
const MAX_CONCURRENT_DOCKER_BUILDS = 2;
const MAX_INSTALL_ATTEMPTS = 3;
const NPM_REGISTRY = "https://registry.npmjs.org/";
// pnpm 9 uses the JavaScript CLI, which runs on the noexec /tmp mount used
// by the builder. Newer pnpm releases include a native binary that cannot run
// from that mount. Lockfile v9 is supported by this pinned compatibility CLI.
const PNPM_COMMAND = "corepack pnpm@9.15.4";

let activeDockerBuilds = 0;
const dockerWaiters: Array<() => void> = [];

async function acquireDockerSlot(): Promise<void> {
  if (activeDockerBuilds < MAX_CONCURRENT_DOCKER_BUILDS) {
    activeDockerBuilds++;
    return;
  }
  await new Promise<void>((resolve) => dockerWaiters.push(resolve));
  activeDockerBuilds++;
}

function releaseDockerSlot(): void {
  activeDockerBuilds--;
  dockerWaiters.shift()?.();
}

async function dockerAvailable(): Promise<boolean> {
  return new Promise((resolve) => {
    execFile("docker", ["info", "--format", "{{.ServerVersion}}"], { timeout: 3000 }, (err, stdout) => {
      resolve(!err && stdout.trim().length > 0);
    });
  });
}

export async function dockerSandboxAvailable(): Promise<boolean> {
  return dockerAvailable();
}

export async function runDockerBuild(spec: BuildSpec): Promise<BuildResult> {
  await acquireDockerSlot();
  const startedAt = Date.now();
  const workDir = path.join(sandboxDirFor(spec.previewId ?? 0), `docker-${Date.now()}`);
  const unique = randomBytes(4).toString("hex");
  const containerName = `forge-build-${spec.previewId ?? "x"}-${Date.now()}-${unique}`;
  let containerStarted = false;

  try {
    await mkdir(path.dirname(workDir), { recursive: true });
    spec.onLog(`[sandbox:docker] extracting ${spec.commitSha.slice(0, 7)}`);
    await extractArchive(spec.gitDir, spec.commitSha, workDir);

    const hasPackageJson = await fileExists(path.join(workDir, "package.json"));
    const hasDockerfile = await fileExists(path.join(workDir, "Dockerfile"));
    if (!hasPackageJson && !hasDockerfile) {
      spec.onLog("[sandbox:docker] no build config — nothing to do");
      return { ok: true, exitCode: 0, durationMs: Date.now() - startedAt, adapter: "docker", output: "nothing to build" };
    }

    if (hasDockerfile) {
      const message = buildCompatibilityGuidance({ kind: "dockerfile" });
      spec.onLog(`[sandbox:docker] BLOCKED: ${message}`);
      return { ok: false, exitCode: null, durationMs: Date.now() - startedAt, adapter: "docker", output: message };
    }

    // Prescan repository scripts and dependency URLs before any package-manager
    // process gets network access.
    const pkgRaw = await packageJsonAt(spec.gitDir, spec.commitSha);
    if (!pkgRaw) {
      spec.onLog("[sandbox:docker] BLOCKED: package.json is too large or could not be read");
      return { ok: false, exitCode: null, durationMs: Date.now() - startedAt, adapter: "docker", output: "package.json could not be read safely" };
    }
    const scan = scanPackageJson(pkgRaw);
    if (!scan.ok) {
      spec.onLog(`[sandbox:docker] BLOCKED: ${scan.reason}`);
      return { ok: false, exitCode: null, durationMs: Date.now() - startedAt, adapter: "docker", output: scan.reason ?? "blocked" };
    }

    const lockFiles = await lockfileNames(workDir);
    if (lockFiles.length > 1) {
      const message = buildCompatibilityGuidance({ kind: "multiple-lockfiles", lockfiles: lockFiles });
      spec.onLog(`[sandbox:docker] BLOCKED: ${message}`);
      return { ok: false, exitCode: null, durationMs: Date.now() - startedAt, adapter: "docker", output: message };
    }
    const lockName = lockFiles[0] ?? null;
    const unsupportedLock = lockName && ["yarn.lock", "bun.lock", "bun.lockb"].includes(lockName) ? lockName : null;
    if (unsupportedLock) {
      const message = buildCompatibilityGuidance({ kind: "unsupported-lockfile", lockfile: unsupportedLock });
      spec.onLog(`[sandbox:docker] BLOCKED: ${message}`);
      return { ok: false, exitCode: null, durationMs: Date.now() - startedAt, adapter: "docker", output: message };
    }
    const hasPnpmLock = lockName === "pnpm-lock.yaml";
    const lockRaw = lockName ? await fileAtCommit(spec.gitDir, spec.commitSha, lockName, 10 * 1024 * 1024) : null;
    if (lockName && !lockRaw) {
      const message = `${hasPnpmLock ? "pnpm" : "npm"} lockfile is too large or could not be read`;
      spec.onLog(`[sandbox:docker] BLOCKED: ${message}`);
      return { ok: false, exitCode: null, durationMs: Date.now() - startedAt, adapter: "docker", output: `${hasPnpmLock ? "pnpm" : "npm"} lockfile could not be read safely` };
    }
    const packageSources = await packageJsonSourcesIn(workDir);
    if ("reason" in packageSources) {
      spec.onLog(`[sandbox:docker] BLOCKED: ${packageSources.reason}`);
      return { ok: false, exitCode: null, durationMs: Date.now() - startedAt, adapter: "docker", output: packageSources.reason };
    }
    const sourceScan = hasPnpmLock
      ? scanPnpmInstallSources(pkgRaw, lockRaw, packageSources.sources)
      : scanNpmInstallSources(pkgRaw, lockRaw, packageSources.sources);
    if ("reason" in sourceScan) {
      const reason = sourceScan.reason ?? "dependency source could not be verified";
      const message = /registry\.npmjs\.org|git or ssh dependency source/i.test(reason)
        ? buildCompatibilityGuidance({ kind: "private-or-git-dependency", reason })
        : reason;
      spec.onLog(`[sandbox:docker] BLOCKED: ${message}`);
      return { ok: false, exitCode: null, durationMs: Date.now() - startedAt, adapter: "docker", output: message };
    }

    if (hasPnpmLock) {
      spec.onLog("[sandbox:docker] using pinned pnpm 9.15.4 with the frozen lockfile");
    } else if (!lockName) {
      spec.onLog("[sandbox:docker] no npm lockfile found; resolving versions from package.json");
    }

    const npmInstall = lockName ? "npm ci" : "npm install --package-lock=false";
    const installCommand = hasPnpmLock
      ? `${PNPM_COMMAND} install --frozen-lockfile --ignore-scripts --ignore-pnpmfile --reporter=append-only --registry=${NPM_REGISTRY}`
      : `${npmInstall} --ignore-scripts --no-audit --no-fund --progress=false --registry=${NPM_REGISTRY} --cache=/tmp/npm-cache`;
    const buildCommand = hasPnpmLock
      ? `${PNPM_COMMAND} rebuild && ${PNPM_COMMAND} run --if-present build`
      : "npm rebuild --offline --no-audit --no-fund && npm run build --if-present";
    const proxyCertArgs = await proxyCertificateArgs();
    if (proxyCertArgs.length > 0) {
      spec.onLog("[sandbox:docker] configured CA mounted for package registry downloads");
    }
    const packageInstallEnv = [
      "NODE_USE_ENV_PROXY=1",
      ...(proxyCertArgs.length > 0 ? ["npm_config_cafile=/run/forge-proxy-ca.pem"] : []),
    ].join(" ");
    const installScript = [
      "set +e",
      "cp -R /src/. /work/",
      "copy_status=$?",
      "if [ \"$copy_status\" -ne 0 ]; then printf '%s\\n' \"$copy_status\" > /tmp/forge-install-status; exit \"$copy_status\"; fi",
      "rm -f /work/.npmrc",
      "cd /work",
      `${packageInstallEnv} ${installCommand}`,
      "install_status=$?",
      "printf '%s\\n' \"$install_status\" > /tmp/forge-install-status",
      "if [ \"$install_status\" -ne 0 ]; then exit \"$install_status\"; fi",
      "echo '[sandbox:docker] dependency download finished; waiting for network isolation'",
      "while [ ! -f /tmp/forge-build-start ]; do sleep 0.2; done",
      `exec env -u HTTP_PROXY -u HTTPS_PROXY -u http_proxy -u https_proxy -u ALL_PROXY -u all_proxy -u NO_PROXY -u no_proxy -u NODE_EXTRA_CA_CERTS -u NODE_USE_ENV_PROXY -u npm_config_cafile sh -c 'cd /work && ${buildCommand}'`,
    ].join("; ");
    const installArgs = [
      "run",
      "--rm",
      "--name", containerName,
      "--cpus", CPUS,
      "--memory", MEM,
      "--network", "bridge",
      "--cap-drop", "ALL",
      "--security-opt", "no-new-privileges",
      "--read-only",
      "--user", "1000:1000",
      "--pids-limit", "128",
      "--tmpfs", "/tmp:rw,noexec,nosuid,nodev,size=128m,uid=1000,gid=1000",
      "--tmpfs", `/work:rw,nosuid,nodev,size=${WORK_SIZE},uid=1000,gid=1000`,
      "-v", `${workDir}:/src:ro`,
      "-w", "/work",
      "-e", "HOME=/tmp",
      "-e", "npm_config_cache=/tmp/npm-cache",
      ...(hasPnpmLock ? [
        "-e", "npm_config_store_dir=/tmp/pnpm-store",
        "-e", "npm_config_manage_package_manager_versions=false",
        "-e", "npm_config_package_manager_strict=false",
      ] : []),
      ...proxyCertArgs,
      "node:22-alpine",
      "sh", "-c", installScript,
    ];
    spec.onLog("[sandbox:docker] installing npm dependencies with lifecycle scripts disabled");
    spec.onLog("[sandbox:docker] repository source is read-only during package download; network package requests use registry.npmjs.org");
    let containerRun: StreamedDockerCommand | undefined;
    let installStatus: number | null = null;
    for (let attempt = 1; attempt <= MAX_INSTALL_ATTEMPTS; attempt++) {
      containerRun = startStreamCommand(installArgs, containerName, spec.onLog);
      containerStarted = true;
      installStatus = await waitForInstallStatus(containerName, containerRun);
      if (installStatus === 0) break;

      const installResult = await containerRun.result;
      if (attempt < MAX_INSTALL_ATTEMPTS && isTransientInstallNetworkFailure(installResult.output)) {
        spec.onLog(`[sandbox:docker] temporary package registry TLS/network failure; retrying dependency install (${attempt + 1}/${MAX_INSTALL_ATTEMPTS})`);
        await new Promise((resolve) => setTimeout(resolve, attempt * 1000));
        continue;
      }
      return { ...installResult, adapter: "docker" };
    }
    if (!containerRun || installStatus !== 0) {
      return { ok: false, exitCode: installStatus, durationMs: Date.now() - startedAt, adapter: "docker", output: "dependency installation failed" };
    }

    spec.onLog("[sandbox:docker] disconnecting the dependency installer from the network");
    await dockerControl(["network", "disconnect", "bridge", containerName], 10_000);
    const networkCount = await dockerControl(["inspect", "--format", "{{len .NetworkSettings.Networks}}", containerName], 5_000);
    if (networkCount !== "0") {
      throw new Error(`build container still has ${networkCount || "unknown"} network connections`);
    }

    spec.onLog("[sandbox:docker] dependency download finished; starting the repository build with networking disabled");
    containerRun.resetTimeout(TIMEOUT_MS);
    await dockerControl(["exec", "--user", "1000:1000", containerName, "touch", BUILD_START_FILE], 5_000);
    return { ...(await containerRun.result), adapter: "docker" };
  } finally {
    if (containerStarted) await dockerControl(["stop", containerName], 5000).catch(() => {});
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
    releaseDockerSlot();
  }
}

function isTransientInstallNetworkFailure(output: string): boolean {
  return /SELF_SIGNED_CERT_IN_CHAIN|self-signed certificate in certificate chain|UNABLE_TO_VERIFY_LEAF_SIGNATURE|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ETIMEDOUT|socket hang up|request timeout/i.test(output);
}

async function waitForInstallStatus(containerName: string, command: StreamedDockerCommand): Promise<number | null> {
  const deadline = Date.now() + TIMEOUT_MS;
  while (Date.now() < deadline) {
    try {
      const status = await dockerControl(["exec", containerName, "cat", INSTALL_STATUS_FILE], 2_000);
      if (/^\d+$/.test(status)) {
        const exitCode = Number(status);
        if (Number.isSafeInteger(exitCode)) return exitCode;
      }
    } catch {
      // The container may still be copying source or running npm ci.
    }
    if (command.isClosed()) return null;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error("dependency installation timed out");
}

async function proxyCertificateArgs(): Promise<string[]> {
  const certPath = process.env.CODEX_PROXY_CERT;
  if (!certPath) return [];
  if (!(await fileExists(certPath))) return [];
  return [
    "--mount", `type=bind,src=${path.resolve(certPath)},dst=/run/forge-proxy-ca.pem,readonly`,
    "-e", "NODE_EXTRA_CA_CERTS=/run/forge-proxy-ca.pem",
  ];
}

async function lockfileNames(workDir: string): Promise<string[]> {
  const names = ["npm-shrinkwrap.json", "package-lock.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock", "bun.lockb"];
  const present: string[] = [];
  for (const name of names) {
    if (await fileExists(path.join(workDir, name))) present.push(name);
  }
  return present;
}

async function packageJsonSourcesIn(root: string): Promise<{ ok: true; sources: Array<{ raw: string; relativeDepth: number }> } | { ok: false; reason: string }> {
  const pending = [root];
  const sources: Array<{ raw: string; relativeDepth: number }> = [];
  let visitedDirectories = 0;
  const rootManifest = path.join(root, "package.json");

  while (pending.length > 0) {
    const directory = pending.pop()!;
    visitedDirectories++;
    if (visitedDirectories > 10_000) return { ok: false, reason: "repository contains too many directories to scan safely" };

    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      return { ok: false, reason: "could not inspect repository package manifests safely" };
    }

    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (entry.name !== ".git" && entry.name !== "node_modules") pending.push(path.join(directory, entry.name));
        continue;
      }
      if (!entry.isFile() || entry.name !== "package.json") continue;

      const manifestPath = path.join(directory, entry.name);
      if (manifestPath === rootManifest) continue;
      try {
        if ((await stat(manifestPath)).size > 256 * 1024) {
          return { ok: false, reason: "a repository package.json is too large to scan safely" };
        }
        const relativeDirectory = path.relative(root, directory);
        const relativeDepth = relativeDirectory ? relativeDirectory.split(path.sep).filter(Boolean).length : 0;
        sources.push({ raw: (await readFile(manifestPath)).toString("utf8"), relativeDepth });
      } catch {
        return { ok: false, reason: "could not read a repository package.json safely" };
      }
      if (sources.length > 10_000) return { ok: false, reason: "repository contains too many package manifests to scan safely" };
    }
  }

  return { ok: true, sources };
}

async function dockerControl(args: string[], timeout: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("docker", args, { timeout, maxBuffer: 64 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error(stderr.trim() || err.message));
      else resolve(stdout.trim());
    });
  });
}

interface StreamedDockerCommand {
  result: Promise<Omit<BuildResult, "adapter">>;
  isClosed: () => boolean;
  resetTimeout: (ms: number) => void;
}

function startStreamCommand(args: string[], containerName: string, onLog: (l: string) => void): StreamedDockerCommand {
  const startedAt = Date.now();
  const child = spawn("docker", args, { stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  let killed = false;
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const resetTimeout = (ms: number) => {
    if (timer) clearTimeout(timer);
    if (closed) return;
    timer = globalThis.setTimeout(() => {
      killed = true;
      onLog("[sandbox:docker] timeout — stopping container");
      execFile("docker", ["kill", containerName], () => {});
      child.kill("SIGKILL");
    }, ms);
  };
  resetTimeout(TIMEOUT_MS);

  const result = new Promise<Omit<BuildResult, "adapter">>((resolve) => {
    const append = (chunk: Buffer) => {
      const used = Buffer.byteLength(output);
      if (used < 2 * 1024 * 1024) {
        const accepted = chunk.subarray(0, 2 * 1024 * 1024 - used);
        const text = accepted.toString();
        output += text;
        for (const line of text.split("\n")) if (line.trim()) onLog(line.slice(0, 2000));
      }
    };
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    child.on("error", (err) => {
      closed = true;
      if (timer) clearTimeout(timer);
      onLog(`[sandbox:docker] spawn error: ${err.message}`);
      resolve({ ok: false, exitCode: null, durationMs: Date.now() - startedAt, output });
    });
    child.on("close", (code) => {
      closed = true;
      if (timer) clearTimeout(timer);
      resolve({ ok: !killed && code === 0, exitCode: code, durationMs: Date.now() - startedAt, output });
    });
  });

  return { result, isClosed: () => closed, resetTimeout };
}

async function fileExists(p: string): Promise<boolean> {
  try {
    const fs = await import("node:fs/promises");
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

/** Look up package.json content at the commit (prescan before build). */
async function packageJsonAt(gitDir: string, sha: string): Promise<string | null> {
  const blobSha = await revParse(gitDir, `${sha}:package.json`);
  if (!blobSha) return null;
  return catFileText(gitDir, blobSha, 256 * 1024);
}

/** Read a package lockfile at the commit (validate before fetching packages). */
async function fileAtCommit(gitDir: string, sha: string, name: string, maxBytes: number): Promise<string | null> {
  const blobSha = await revParse(gitDir, `${sha}:${name}`);
  if (!blobSha) return null;
  return catFileText(gitDir, blobSha, maxBytes);
}
