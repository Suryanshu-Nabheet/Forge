// Docker sandbox adapter — used when `docker info` responds.
// Dependencies are fetched with lifecycle scripts disabled. The same
// container is disconnected from its network before repository build code runs.

import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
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
const BUILD_STATUS_FILE = "/tmp/forge-build-status";
const PREVIEW_RELEASE_FILE = "/tmp/forge-preview-release";
const MAX_CONCURRENT_DOCKER_BUILDS = 2;
const MAX_PREVIEW_PROXY_BIND_ATTEMPTS = 3;
const MAX_INSTALL_ATTEMPTS = 3;
export const DOCKER_CONTAINER_CREATE_TIMEOUT_MS = 60_000;
const NPM_REGISTRY = "https://registry.npmjs.org/";
const PREVIEW_PORT = 3000;
const PREVIEW_PROXY_PORT = 8080;
const PREVIEW_TTL_MS = 60 * 60_000;
const MAX_PREVIEW_TTL_MS = 2 * 60 * 60_000;
export const SANDBOX_NODE_IMAGE = "node:22-alpine@sha256:2dcba0c1231f6aeb65339ab6c76a46f4c1e5f697de5a48243abdcbf50edbc498";
// pnpm 9 uses the JavaScript CLI, which runs on the noexec /tmp mount used
// by the builder. Newer pnpm releases include a native binary that cannot run
// from that mount. Lockfile v9 is supported by this pinned compatibility CLI.
const PNPM_COMMAND = "corepack pnpm@9.15.4";

export async function startPreviewProxyWithRetry(
  start: () => Promise<unknown>,
  removeFailedProxy: () => Promise<unknown>,
  onRetry: (nextAttempt: number, maxAttempts: number) => void,
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await start();
      return;
    } catch (err) {
      const portCollision = err instanceof Error
        && /RootlessKit PortManager\.AddPort\(\)[\s\S]*address already in use/i.test(err.message);
      if (!portCollision || attempt >= MAX_PREVIEW_PROXY_BIND_ATTEMPTS) throw err;
      await removeFailedProxy().catch(() => {});
      onRetry(attempt + 1, MAX_PREVIEW_PROXY_BIND_ATTEMPTS);
    }
  }
}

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
    execFile("docker", dockerArgs(["info", "--format", "{{.ServerVersion}}"]), { timeout: 3000, env: dockerEnvironment() }, (err, stdout) => {
      resolve(!err && stdout.trim().length > 0);
    });
  });
}

export async function dockerSandboxAvailable(): Promise<boolean> {
  return dockerAvailable();
}

export async function runDockerBuild(spec: BuildSpec): Promise<BuildResult> {
  if (spec.preserveWorkspace && (!Number.isSafeInteger(spec.previewId) || (spec.previewId ?? 0) <= 0)) {
    return { ok: false, exitCode: null, durationMs: 0, adapter: "docker", output: "a live preview workspace needs a positive preview id" };
  }
  const configuredWorkRoot = process.env.FORGE_PREVIEW_WORK_ROOT;
  const workRoot = configuredWorkRoot
    ? path.join(path.resolve(configuredWorkRoot), `preview-${spec.previewId ?? 0}`)
    : sandboxDirFor(spec.previewId ?? 0);
  const workDir = path.join(workRoot, `docker-${Date.now()}`);
  const dockerWorkDir = dockerVisibleWorkPath(workDir);
  await acquireDockerSlot();
  const startedAt = Date.now();
  const unique = randomBytes(4).toString("hex");
  const keeperName = spec.preserveWorkspace ? `forge-preview-keeper-${spec.previewId}` : undefined;
  const builderName = spec.preserveWorkspace ? `forge-preview-builder-${spec.previewId}` : undefined;
  const workspaceVolume = spec.preserveWorkspace ? `forge-preview-workspace-${spec.previewId}` : undefined;
  const containerName = builderName ?? `forge-build-${spec.previewId ?? "x"}-${Date.now()}-${unique}`;
  let containerStarted = false;
  let keeperStarted = false;
  let workspaceVolumeCreated = false;
  let keepWorkspace = false;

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
    const buildScript = spec.preserveWorkspace
      ? `cd /work && ${buildCommand}; build_status=$?; printf "%s\\n" "$build_status" > ${BUILD_STATUS_FILE}; if [ "$build_status" -ne 0 ]; then exit "$build_status"; fi; echo "[sandbox:docker] build complete; keeping the preview workspace mounted"; while [ ! -f ${PREVIEW_RELEASE_FILE} ]; do sleep 1; done; exit 0`
      : `cd /work && ${buildCommand}`;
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
      `exec env -u HTTP_PROXY -u HTTPS_PROXY -u http_proxy -u https_proxy -u ALL_PROXY -u all_proxy -u NO_PROXY -u no_proxy -u NODE_EXTRA_CA_CERTS -u NODE_USE_ENV_PROXY -u npm_config_cafile sh -c '${buildScript}'`,
    ].join("; ");
    const installArgs = [
      "run",
      ...(spec.preserveWorkspace ? ["--detach"] : ["--rm"]),
      "--name", containerName,
      ...(spec.preserveWorkspace ? ["--label", `com.forge.preview=${spec.previewId}`] : []),
      "--cpus", CPUS,
      "--memory", MEM,
      "--network", "bridge",
      "--cap-drop", "ALL",
      "--security-opt", "no-new-privileges",
      "--read-only",
      "--user", "1000:1000",
      "--pids-limit", "128",
      "--tmpfs", "/tmp:rw,noexec,nosuid,nodev,size=128m,uid=1000,gid=1000",
      ...(workspaceVolume ? ["--volume", `${workspaceVolume}:/work`] : ["--tmpfs", `/work:rw,nosuid,nodev,size=${WORK_SIZE},uid=1000,gid=1000`]),
      "-v", `${dockerWorkDir}:/src:ro`,
      "-w", "/work",
      "-e", "HOME=/tmp",
      "-e", "npm_config_cache=/tmp/npm-cache",
      ...(hasPnpmLock ? [
        "-e", "npm_config_store_dir=/tmp/pnpm-store",
        "-e", "npm_config_manage_package_manager_versions=false",
        "-e", "npm_config_package_manager_strict=false",
      ] : []),
      ...proxyCertArgs,
      SANDBOX_NODE_IMAGE,
      "sh", "-c", installScript,
    ];
    spec.onLog("[sandbox:docker] installing npm dependencies with lifecycle scripts disabled");
    spec.onLog("[sandbox:docker] repository source is read-only during package download; network package requests use registry.npmjs.org");
    let containerRun: StreamedDockerCommand | undefined;
    let installStatus: number | null = null;
    for (let attempt = 1; attempt <= MAX_INSTALL_ATTEMPTS; attempt++) {
      if (workspaceVolume && !workspaceVolumeCreated) {
        await createPreviewWorkspaceVolume(workspaceVolume, spec.previewId!);
        workspaceVolumeCreated = true;
      }
      if (spec.preserveWorkspace) {
        // Detached mode keeps the builder mounted after the build exits. Follow
        // its logs separately so the host never needs to copy the tmpfs files.
        containerStarted = true;
        await dockerControl(installArgs, 30_000);
        containerRun = startStreamCommand(["logs", "--follow", containerName], containerName, spec.onLog);
      } else {
        containerRun = startStreamCommand(installArgs, containerName, spec.onLog);
        containerStarted = true;
      }
      installStatus = await waitForInstallStatus(containerName, containerRun);
      if (installStatus === 0) break;

      const installResult = await containerRun.result;
      if (attempt < MAX_INSTALL_ATTEMPTS && isTransientInstallNetworkFailure(installResult.output)) {
        spec.onLog(`[sandbox:docker] temporary package registry TLS/network failure; retrying dependency install (${attempt + 1}/${MAX_INSTALL_ATTEMPTS})`);
        await dockerControl(["rm", "-f", containerName], 5000).catch(() => {});
        containerStarted = false;
        if (workspaceVolume && workspaceVolumeCreated) {
          await dockerControl(["volume", "rm", "-f", workspaceVolume], 5000).catch(() => {});
          workspaceVolumeCreated = false;
        }
        await new Promise((resolve) => setTimeout(resolve, attempt * 1000));
        continue;
      }
      return {
        ...installResult,
        ok: false,
        exitCode: installStatus ?? installResult.exitCode,
        output: installResult.output || "dependency installation failed",
        adapter: "docker",
      };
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
    if (spec.preserveWorkspace) {
      const buildStatus = await waitForBuildStatus(containerName, containerRun);
      if (buildStatus === 0) {
        spec.onLog("[sandbox:docker] preserving the isolated build workspace in a bounded in-memory Docker volume");
        await dockerControl(["exec", "--user", "1000:1000", containerName, "test", "-f", "/work/package.json"], 5_000);
        keeperStarted = true;
        await dockerControl([
          "run", "--detach", "--name", keeperName!,
          "--label", `com.forge.preview=${spec.previewId}`,
          "--network", "none",
          "--cpus", "0.10",
          "--memory", "32m",
          "--memory-swap", "32m",
          "--pids-limit", "8",
          "--cap-drop", "ALL",
          "--security-opt", "no-new-privileges",
          "--read-only",
          "--user", "1000:1000",
          "--tmpfs", "/tmp:rw,noexec,nosuid,nodev,size=1m,uid=1000,gid=1000",
          "--volume", `${workspaceVolume}:/work:ro`,
          SANDBOX_NODE_IMAGE, "sh", "-c", "while :; do sleep 60; done",
        ], DOCKER_CONTAINER_CREATE_TIMEOUT_MS);
        containerRun.disableTimeout();
        containerRun.detach();
        // Detached builders can take several seconds to stop after package
        // installation and build I/O; don't fail a ready workspace solely
        // because a busy Docker daemon exceeds the ordinary cleanup timeout.
        await dockerControl(["rm", "-f", containerName], 20_000);
        containerStarted = false;
        keepWorkspace = true;
        return {
          ok: true,
          exitCode: 0,
          durationMs: Date.now() - startedAt,
          adapter: "docker",
          output: "build complete; isolated preview workspace is ready",
          workspaceVolume,
          keeperName,
        };
      }
      const result = await containerRun.result;
      return {
        ...result,
        ok: false,
        exitCode: buildStatus ?? result.exitCode,
        output: result.output || "repository build failed",
        adapter: "docker",
      };
    }
    const result = await containerRun.result;
    return { ...result, adapter: "docker" };
  } finally {
    if (containerStarted && !keepWorkspace) await dockerControl(["rm", "-f", containerName], 5000).catch(() => {});
    if (keeperStarted && !keepWorkspace) await dockerControl(["rm", "-f", keeperName!], 5000).catch(() => {});
    if (workspaceVolume && workspaceVolumeCreated && !keepWorkspace) {
      await dockerControl(["volume", "rm", "-f", workspaceVolume], 5000).catch(() => {});
    }
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
    releaseDockerSlot();
  }
}

export interface DockerPreviewSpec extends BuildSpec {
  previewId: number;
  ttlMs?: number;
}

export interface DockerPreviewResult extends BuildResult {
  url?: string;
  tokenHash?: string;
  expiresAt?: Date;
  runtimeName?: string;
  proxyName?: string;
  networkName?: string;
  keeperName?: string;
  workspaceVolume?: string;
}

/** Build and start an app in a no-egress runtime behind an expiring token proxy. */
export async function runDockerPreview(spec: DockerPreviewSpec): Promise<DockerPreviewResult> {
  const startedAt = Date.now();
  const previewId = spec.previewId;
  const runtimeName = `forge-preview-runtime-${previewId}`;
  const keeperName = `forge-preview-keeper-${previewId}`;
  const builderName = `forge-preview-builder-${previewId}`;
  const workspaceVolume = `forge-preview-workspace-${previewId}`;
  const proxyName = `forge-preview-proxy-${previewId}`;
  const networkName = `forge-preview-net-${previewId}`;
  const ttlMs = Math.min(MAX_PREVIEW_TTL_MS, Math.max(60_000, spec.ttlMs ?? PREVIEW_TTL_MS));
  const expiresAt = new Date(Date.now() + ttlMs);

  if (!Number.isSafeInteger(previewId) || previewId <= 0) {
    return previewFailure(startedAt, "preview id must be a positive integer");
  }

  let origin: PreviewOrigin;
  try {
    origin = await previewOrigin();
  } catch (err) {
    return previewFailure(startedAt, err instanceof Error ? err.message : String(err));
  }

  const pkgRaw = await packageJsonAt(spec.gitDir, spec.commitSha).catch(() => null);
  if (!pkgRaw) return previewFailure(startedAt, "live previews need a readable root package.json");
  try {
    const manifest = JSON.parse(pkgRaw) as { scripts?: Record<string, unknown> };
    if (typeof manifest.scripts?.start !== "string" || !manifest.scripts.start.trim()) {
      return previewFailure(startedAt, "live previews need a root package.json with a start script that listens on PORT=3000 and HOST=0.0.0.0");
    }
  } catch {
    return previewFailure(startedAt, "package.json is invalid; a live preview cannot be started");
  }

  const token = randomBytes(32).toString("base64url");
  const tokenHash = createHash("sha256").update(token).digest("hex");
  let runtimeStarted = false;
  let proxyStarted = false;
  let networkCreated = false;
  let workspaceReady = false;

  try {
    // A repeated build for one row must not inherit old containers or files.
    await stopDockerPreview(previewId);
    const build = await runDockerBuild({ ...spec, preserveWorkspace: true });
    if (!build.ok || !build.workspaceVolume || !build.keeperName) {
      return { ...build, durationMs: Date.now() - startedAt };
    }
    workspaceReady = true;

    spec.onLog("[preview] creating an isolated network with no internet access");
    await dockerControl(["network", "create", "--internal", "--label", `com.forge.preview=${previewId}`, networkName], 10_000);
    networkCreated = true;

    spec.onLog("[preview] starting the application with read-only files and resource limits");
    await dockerControl([
      "run", "--detach", "--name", runtimeName,
      "--label", `com.forge.preview=${previewId}`,
      "--network", networkName,
      "--network-alias", "forge-runtime",
      "--cpus", CPUS,
      "--memory", MEM,
      "--memory-swap", MEM,
      "--pids-limit", "128",
      "--cap-drop", "ALL",
      "--security-opt", "no-new-privileges",
      "--read-only",
      "--user", "1000:1000",
      "--tmpfs", "/tmp:rw,noexec,nosuid,nodev,size=128m,uid=1000,gid=1000",
      // The bounded tmpfs workspace is private to this preview. Keeping it
      // writable lets common app servers create caches without exposing host files.
      "--volume", `${workspaceVolume}:/work`,
      "--workdir", "/work",
      "--env", "HOME=/tmp",
      "--env", "NODE_ENV=production",
      "--env", `PORT=${PREVIEW_PORT}`,
      "--env", "HOST=0.0.0.0",
      "--env", "NEXT_TELEMETRY_DISABLED=1",
      SANDBOX_NODE_IMAGE, "sh", "-c", "exec npm run start",
    ], DOCKER_CONTAINER_CREATE_TIMEOUT_MS);
    runtimeStarted = true;
    await waitForContainerHttp(runtimeName, PREVIEW_PORT, 60_000);

    spec.onLog("[preview] starting the access-controlled proxy");
    const proxyArgs = [
      "run", "--detach", "--name", proxyName,
      "--label", `com.forge.preview=${previewId}`,
      "--network", "bridge",
      "--publish", `${origin.bind}::${PREVIEW_PROXY_PORT}/tcp`,
      "--cpus", "0.25",
      "--memory", "128m",
      "--memory-swap", "128m",
      "--pids-limit", "32",
      "--cap-drop", "ALL",
      "--security-opt", "no-new-privileges",
      "--read-only",
      "--tmpfs", "/tmp:rw,noexec,nosuid,nodev,size=16m",
      "--env", `FORGE_PREVIEW_ID=${previewId}`,
      "--env", `FORGE_PREVIEW_TOKEN_HASH=${tokenHash}`,
      "--env", `FORGE_PREVIEW_EXPIRES_AT=${expiresAt.getTime()}`,
      "--env", `FORGE_PREVIEW_UPSTREAM=forge-runtime:${PREVIEW_PORT}`,
      "--env", `FORGE_PREVIEW_TLS=${origin.protocol === "https:" ? "1" : "0"}`,
      ...(origin.certPath && origin.keyPath ? [
        "--volume", `${origin.certPath}:/run/forge-preview/tls.crt:ro`,
        "--volume", `${origin.keyPath}:/run/forge-preview/tls.key:ro`,
        "--user", "0:0",
      ] : ["--user", "1000:1000"]),
      SANDBOX_NODE_IMAGE, "node", "-e", PREVIEW_PROXY_SCRIPT,
    ];
    await startPreviewProxyWithRetry(
      () => dockerControl(proxyArgs, DOCKER_CONTAINER_CREATE_TIMEOUT_MS),
      () => dockerControl(["rm", "-f", proxyName], 5_000),
      (nextAttempt, maxAttempts) => spec.onLog(`[preview] Docker assigned a host port that was already in use; retrying (${nextAttempt}/${maxAttempts})`),
    );
    proxyStarted = true;
    await dockerControl(["network", "connect", networkName, proxyName], 10_000);
    await waitForContainerHttp(proxyName, PREVIEW_PROXY_PORT, 15_000, origin.protocol === "https:");

    const portBinding = await dockerControl(["port", proxyName, `${PREVIEW_PROXY_PORT}/tcp`], 5000);
    const portMatch = /:(\d+)\s*$/.exec(portBinding);
    const hostPort = Number(portMatch?.[1]);
    if (!Number.isInteger(hostPort) || hostPort < 1 || hostPort > 65535) {
      throw new Error("Docker did not assign a usable preview port");
    }
    const urlHost = origin.host.includes(":") && !origin.host.startsWith("[") ? `[${origin.host}]` : origin.host;
    const url = new URL(`${origin.protocol}//${urlHost}/`);
    url.port = String(hostPort);
    url.searchParams.set("access", token);
    spec.onLog(`[preview] live preview is ready and expires at ${expiresAt.toISOString()}`);
    return {
      ok: true,
      exitCode: 0,
      durationMs: Date.now() - startedAt,
      adapter: "docker",
      output: "live preview started",
      url: url.toString(),
      tokenHash,
      expiresAt,
      runtimeName,
      proxyName,
      networkName,
      keeperName,
      workspaceVolume,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    spec.onLog(`[preview] failed to start: ${message}`);
    if (proxyStarted || runtimeStarted || networkCreated || workspaceReady) await stopDockerPreview(previewId);
    else {
      if (proxyStarted) await dockerControl(["rm", "-f", proxyName], 5000).catch(() => {});
      if (runtimeStarted) await dockerControl(["rm", "-f", runtimeName], 5000).catch(() => {});
      if (networkCreated) await dockerControl(["network", "rm", networkName], 5000).catch(() => {});
    }
    return previewFailure(startedAt, message);
  }
}

export async function stopDockerPreview(previewId: number): Promise<void> {
  if (!Number.isSafeInteger(previewId) || previewId <= 0) return;
  await dockerControl(["rm", "-f", `forge-preview-proxy-${previewId}`], 5000).catch(() => {});
  await dockerControl(["rm", "-f", `forge-preview-runtime-${previewId}`], 5000).catch(() => {});
  await dockerControl(["rm", "-f", `forge-preview-keeper-${previewId}`], 5000).catch(() => {});
  await dockerControl(["rm", "-f", `forge-preview-builder-${previewId}`], 5000).catch(() => {});
  await dockerControl(["network", "rm", `forge-preview-net-${previewId}`], 5000).catch(() => {});
  await dockerControl(["volume", "rm", "-f", `forge-preview-workspace-${previewId}`], 5000).catch(() => {});
}

/** Remove Docker preview resources whose database row no longer exists. */
export async function reapDockerPreviews(activePreviewIds: number[]): Promise<void> {
  const active = new Set(activePreviewIds.filter((id) => Number.isSafeInteger(id) && id > 0));
  const labels = await Promise.all([
    dockerControl(["ps", "--all", "--filter", "label=com.forge.preview", "--format", "{{.Names}}"], 10_000),
    dockerControl(["volume", "ls", "--filter", "label=com.forge.preview", "--format", "{{.Name}}"], 10_000),
    dockerControl(["network", "ls", "--filter", "label=com.forge.preview", "--format", "{{.Name}}"], 10_000),
  ]);
  const discovered = new Set<number>();
  for (const label of labels.flatMap((value) => value.split(/\s+/))) {
    const match = /^forge-preview-(?:proxy|runtime|keeper|builder|net|workspace)-(\d+)$/.exec(label);
    if (!match) continue;
    const id = Number(match[1]);
    if (Number.isSafeInteger(id) && id > 0) discovered.add(id);
  }
  for (const id of discovered) {
    if (!active.has(id)) await stopDockerPreview(id);
  }
}

interface PreviewOrigin {
  host: string;
  protocol: "http:" | "https:";
  bind: string;
  certPath?: string;
  keyPath?: string;
}

async function previewOrigin(): Promise<PreviewOrigin> {
  const configuredOrigin = process.env.FORGE_PREVIEW_EXTERNAL_URL ?? process.env.FORGE_EXTERNAL_URL;
  const base = new URL(configuredOrigin ?? `http://localhost:${process.env.FORGE_PORT ?? "3000"}`);
  const rawProtocol = process.env.FORGE_PREVIEW_PROTOCOL ?? base.protocol;
  const protocol = rawProtocol.endsWith(":") ? rawProtocol : `${rawProtocol}:`;
  if (protocol !== "http:" && protocol !== "https:") throw new Error("FORGE_PREVIEW_PROTOCOL must be http or https");
  if (process.env.NODE_ENV === "production" && protocol !== "https:") {
    throw new Error("production previews require HTTPS; configure FORGE_PREVIEW_PROTOCOL=https and a preview TLS certificate");
  }
  const host = process.env.FORGE_PREVIEW_PUBLIC_HOST ?? base.hostname;
  if (!host || /[\s\/@?#]/.test(host)) throw new Error("configure a valid FORGE_PREVIEW_PUBLIC_HOST or FORGE_EXTERNAL_URL");
  const bind = process.env.FORGE_PREVIEW_BIND ?? "0.0.0.0";
  if (bind !== "0.0.0.0" && bind !== "127.0.0.1") throw new Error("FORGE_PREVIEW_BIND must be 0.0.0.0 or 127.0.0.1");

  const certPath = process.env.FORGE_PREVIEW_TLS_CERT ? path.resolve(process.env.FORGE_PREVIEW_TLS_CERT) : undefined;
  const keyPath = process.env.FORGE_PREVIEW_TLS_KEY ? path.resolve(process.env.FORGE_PREVIEW_TLS_KEY) : undefined;
  if (protocol === "https:") {
    if (!certPath || !keyPath || !(await fileExists(certPath)) || !(await fileExists(keyPath))) {
      throw new Error("HTTPS previews require readable FORGE_PREVIEW_TLS_CERT and FORGE_PREVIEW_TLS_KEY files");
    }
  }
  return { host, protocol, bind, ...(certPath && keyPath ? { certPath, keyPath } : {}) };
}

async function waitForContainerHttp(containerName: string, port: number, timeoutMs: number, tls = false): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const scheme = tls ? "https" : "http";
  const healthCheck = tls
    ? `const https=require("https");https.get({hostname:"127.0.0.1",port:${port},path:"/_forge_healthz",rejectUnauthorized:false},r=>process.exit(r.statusCode===204?0:1)).on("error",()=>process.exit(1))`
    : `fetch("http://127.0.0.1:${port}/").then(()=>process.exit(0)).catch(()=>process.exit(1))`;
  while (Date.now() < deadline) {
    try {
      await dockerControl(["exec", "--user", "1000:1000", containerName, "node", "-e", healthCheck], 3000);
      return;
    } catch {
      const running = await dockerControl(["inspect", "--format", "{{.State.Running}}", containerName], 3000).catch(() => "false");
      if (running !== "true") {
        const state = await dockerControl(["inspect", "--format", "{{.State.Status}}|{{.State.ExitCode}}|{{.State.Error}}|{{.Config.WorkingDir}}|{{json .Config.Cmd}}", containerName], 3000).catch(() => "unavailable");
        const logs = await dockerControl(["logs", "--tail", "40", containerName], 5000).catch(() => "");
        throw new Error(`${containerName} exited before becoming ready (${state})${logs ? `: ${logs.slice(0, 2000)}` : ""}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 350));
    }
  }
  throw new Error(`${containerName} did not become ready in ${timeoutMs / 1000} seconds (${scheme})`);
}

function previewFailure(startedAt: number, output: string): DockerPreviewResult {
  return { ok: false, exitCode: null, durationMs: Date.now() - startedAt, adapter: "docker", output };
}

const PREVIEW_PROXY_SCRIPT = String.raw`
const http = require("node:http");
const https = require("node:https");
const { createHash, timingSafeEqual } = require("node:crypto");
const fs = require("node:fs");
const previewId = process.env.FORGE_PREVIEW_ID;
const cookieName = "forge_preview_" + previewId + "_access";
const cookiePrefix = "forge_preview_" + previewId + "_";
const expectedHash = Buffer.from(process.env.FORGE_PREVIEW_TOKEN_HASH || "", "hex");
const expiresAt = Number(process.env.FORGE_PREVIEW_EXPIRES_AT);
const upstream = new URL("http://" + process.env.FORGE_PREVIEW_UPSTREAM);
const secure = process.env.FORGE_PREVIEW_TLS === "1";
function tokenMatches(token) {
  if (typeof token !== "string" || token.length < 32 || expectedHash.length !== 32) return false;
  const actual = createHash("sha256").update(token).digest();
  return timingSafeEqual(actual, expectedHash);
}
function cookie(header, name) {
  for (const part of String(header || "").split(";")) {
    const split = part.trim().indexOf("=");
    if (split < 1 || part.trim().slice(0, split) !== name) continue;
    return part.trim().slice(split + 1);
  }
  return null;
}
function respond(res, status, message) {
  res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
  res.end(message);
}
function makeAppCookie(header) {
  const values = [];
  for (const part of String(header || "").split(";")) {
    const item = part.trim();
    const split = item.indexOf("=");
    if (split < 1) continue;
    const name = item.slice(0, split);
    if (name === cookieName) continue;
    if (name.startsWith(cookiePrefix)) values.push(name.slice(cookiePrefix.length) + item.slice(split));
  }
  return values.join("; ");
}
function appSetCookies(values) {
  return (Array.isArray(values) ? values : values ? [values] : []).slice(0, 20).flatMap(line => {
    const segments = String(line).split(";");
    const first = segments.shift().trim();
    const split = first.indexOf("=");
    if (split < 1) return [];
    const name = first.slice(0, split);
    if (!/^[!#$%&'*+.^_|~0-9A-Za-z-]+$/.test(name) || /^(forge_|__Host-forge|__Secure-forge)/i.test(name)) return [];
    const rewrittenName = cookiePrefix + name;
    if (rewrittenName.length > 240) return [];
    const attrs = segments.map(s => s.trim()).filter(s => s && !/^domain=/i.test(s) && !/^path=/i.test(s));
    return [rewrittenName + first.slice(split) + "; Path=/" + (attrs.length ? "; " + attrs.join("; ") : "")];
  });
}
function handler(req, res) {
  const url = new URL(req.url || "/", "http://preview.invalid");
  res.setHeader("Referrer-Policy", "no-referrer");
  if (url.pathname === "/_forge_healthz") { res.writeHead(204, { "Cache-Control": "no-store" }); return res.end(); }
  if (Date.now() >= expiresAt) return respond(res, 410, "preview expired");
  const access = url.searchParams.get("access");
  if (url.pathname === "/" && access !== null && !tokenMatches(cookie(req.headers.cookie, cookieName))) {
    if (url.pathname !== "/" || !tokenMatches(access)) return respond(res, 401, "invalid preview link");
    const clean = new URL(url);
    clean.searchParams.delete("access");
    const maxAge = Math.max(0, Math.floor((expiresAt - Date.now()) / 1000));
    res.writeHead(303, {
      "Location": clean.pathname + clean.search + clean.hash,
      "Cache-Control": "no-store",
      "Set-Cookie": cookieName + "=" + access + "; Path=/; HttpOnly; SameSite=Lax; Max-Age=" + maxAge + (secure ? "; Secure" : ""),
    });
    return res.end();
  }
  const savedToken = cookie(req.headers.cookie, cookieName);
  if (!tokenMatches(savedToken)) return respond(res, 401, "preview access required");

  const appCookie = makeAppCookie(req.headers.cookie);
  // The link token is only for the initial grant; strip its cookie before
  // forwarding any app cookies upstream.
  url.searchParams.delete("access");
  const headers = { ...req.headers };
  delete headers.cookie;
  delete headers.host;
  delete headers.connection;
  delete headers.authorization;
  delete headers["x-forwarded-for"];
  delete headers["x-forwarded-host"];
  delete headers["x-forwarded-proto"];
  delete headers["x-forwarded-port"];
  if (appCookie) headers.cookie = appCookie;
  headers.host = upstream.host;
  headers["x-forwarded-host"] = req.headers.host || "";
  headers["x-forwarded-proto"] = secure ? "https" : "http";
  const hostPort = String(req.headers.host || "").split(":").pop();
  headers["x-forwarded-port"] = hostPort || "80";
  const proxy = (req.socket.encrypted ? https : http).request({
    hostname: upstream.hostname,
    port: Number(upstream.port),
    method: req.method,
    path: url.pathname + url.search,
    headers,
    timeout: 60_000,
  }, upstreamRes => {
    const responseHeaders = { ...upstreamRes.headers, "referrer-policy": "no-referrer", "x-content-type-options": "nosniff" };
    const rewritten = appSetCookies(upstreamRes.headers["set-cookie"]);
    if (rewritten.length) responseHeaders["set-cookie"] = rewritten;
    else delete responseHeaders["set-cookie"];
    res.writeHead(upstreamRes.statusCode || 502, responseHeaders);
    upstreamRes.pipe(res);
  });
  proxy.on("timeout", () => proxy.destroy(new Error("upstream timeout")));
  proxy.on("error", () => { if (!res.headersSent) respond(res, 502, "preview app unavailable"); else res.destroy(); });
  req.pipe(proxy);
}
const server = secure
  ? https.createServer({ key: fs.readFileSync("/run/forge-preview/tls.key"), cert: fs.readFileSync("/run/forge-preview/tls.crt") }, handler)
  : http.createServer(handler);
server.headersTimeout = 10_000;
server.requestTimeout = 60_000;
server.listen(8080, "0.0.0.0");
`;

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

async function waitForBuildStatus(containerName: string, command: StreamedDockerCommand): Promise<number | null> {
  const deadline = Date.now() + TIMEOUT_MS;
  while (Date.now() < deadline) {
    try {
      const status = await dockerControl(["exec", containerName, "cat", BUILD_STATUS_FILE], 2_000);
      if (/^\d+$/.test(status)) {
        const exitCode = Number(status);
        if (Number.isSafeInteger(exitCode)) return exitCode;
      }
    } catch {
      // The build is still running or the container already exited.
    }
    if (command.isClosed()) return null;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error("repository build timed out before the runtime workspace could be preserved");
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
    execFile("docker", dockerArgs(args), { timeout, maxBuffer: 64 * 1024, env: dockerEnvironment() }, (err, stdout, stderr) => {
      if (err) reject(new Error(stderr.trim() || err.message));
      else resolve(stdout.trim());
    });
  });
}

function dockerArgs(args: string[]): string[] {
  return ["--host=unix:///var/run/docker.sock", ...args];
}

function dockerEnvironment(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.DOCKER_HOST;
  delete env.DOCKER_CONTEXT;
  delete env.DOCKER_TLS;
  delete env.DOCKER_TLS_VERIFY;
  delete env.DOCKER_CERT_PATH;
  return env;
}

/** Translate an app-container work path to the matching Docker-host path. */
function dockerVisibleWorkPath(containerPath: string): string {
  const containerRoot = process.env.FORGE_PREVIEW_WORK_ROOT;
  const dockerRoot = process.env.FORGE_PREVIEW_DOCKER_WORK_ROOT;
  if (Boolean(containerRoot) !== Boolean(dockerRoot)) {
    throw new Error("configure both FORGE_PREVIEW_WORK_ROOT and FORGE_PREVIEW_DOCKER_WORK_ROOT for a containerized Docker client");
  }
  if (!containerRoot || !dockerRoot) return containerPath;
  if (!path.isAbsolute(containerRoot) || !path.isAbsolute(dockerRoot)) {
    throw new Error("preview work roots must be absolute paths visible to the Forge container and Docker daemon");
  }
  const relative = path.relative(path.resolve(containerRoot), path.resolve(containerPath));
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error("preview source directory is outside FORGE_PREVIEW_WORK_ROOT");
  }
  return path.join(path.resolve(dockerRoot), relative);
}

async function createPreviewWorkspaceVolume(volumeName: string, previewId: number): Promise<void> {
  await dockerControl([
    "volume", "create",
    "--driver", "local",
    "--opt", "type=tmpfs",
    "--opt", "device=tmpfs",
    "--opt", `o=size=${WORK_SIZE},uid=1000,gid=1000,nosuid,nodev`,
    "--label", `com.forge.preview=${previewId}`,
    volumeName,
  ], 10_000);
}

interface StreamedDockerCommand {
  result: Promise<Omit<BuildResult, "adapter">>;
  isClosed: () => boolean;
  resetTimeout: (ms: number) => void;
  disableTimeout: () => void;
  detach: () => void;
}

function startStreamCommand(args: string[], containerName: string, onLog: (l: string) => void): StreamedDockerCommand {
  const startedAt = Date.now();
  const child = spawn("docker", dockerArgs(args), { stdio: ["ignore", "pipe", "pipe"], env: dockerEnvironment() });
  let output = "";
  let killed = false;
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const resetTimeout = (ms: number) => {
    if (timer) clearTimeout(timer);
    timer = undefined;
    if (closed) return;
    timer = globalThis.setTimeout(() => {
      killed = true;
      onLog("[sandbox:docker] timeout — stopping container");
      execFile("docker", ["kill", containerName], () => {});
      child.kill("SIGKILL");
    }, ms);
  };
  const disableTimeout = () => {
    if (timer) clearTimeout(timer);
    timer = undefined;
  };
  const detach = () => {
    disableTimeout();
    if (!closed) child.kill("SIGTERM");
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

  return { result, isClosed: () => closed, resetTimeout, disableTimeout, detach };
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
