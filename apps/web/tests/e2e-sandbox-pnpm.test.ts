import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { dockerSandboxAvailable, runDockerBuild } from "@forge/sandbox";

const exec = promisify(execFile);
const dockerAvailable = await dockerSandboxAvailable();
const originalStorageRoot = process.env.FORGE_STORAGE_ROOT;

afterEach(() => {
  if (originalStorageRoot === undefined) delete process.env.FORGE_STORAGE_ROOT;
  else process.env.FORGE_STORAGE_ROOT = originalStorageRoot;
});

describe("pnpm Docker sandbox", () => {
  it.skipIf(!dockerAvailable)("installs a frozen workspace lockfile and builds after network isolation", async () => {
    const temp = await mkdtemp(path.join(tmpdir(), "forge-pnpm-build-"));
    const workDir = path.join(temp, "work");
    const gitDir = path.join(temp, "repo.git");
    const fixture = path.join(process.cwd(), "tests", "fixtures", "sandbox-pnpm-workspace");
    const logs: string[] = [];

    try {
      await cp(fixture, workDir, { recursive: true });
      await exec("git", ["init", "--quiet", workDir]);
      await exec("git", ["-C", workDir, "config", "user.name", "Forge test"]);
      await exec("git", ["-C", workDir, "config", "user.email", "forge-test@example.invalid"]);
      await exec("git", ["-C", workDir, "add", "."]);
      await exec("git", ["-C", workDir, "commit", "--quiet", "-m", "pnpm sandbox fixture"]);
      await exec("git", ["init", "--bare", "--quiet", gitDir]);
      await exec("git", ["-C", workDir, "remote", "add", "origin", gitDir]);
      await exec("git", ["-C", workDir, "push", "--quiet", "origin", "HEAD:refs/heads/main"]);
      const { stdout } = await exec("git", ["-C", workDir, "rev-parse", "HEAD"]);

      process.env.FORGE_STORAGE_ROOT = path.join(temp, "storage");
      const result = await runDockerBuild({
        gitDir,
        commitSha: stdout.trim(),
        previewId: 1,
        onLog: (line) => logs.push(line),
      });

      if (!result.ok) {
        throw new Error(`sandbox build failed with exit code ${result.exitCode}\n${logs.join("\n")}`);
      }
      expect(result).toMatchObject({ adapter: "docker", exitCode: 0 });
      if (process.env.CODEX_PROXY_CERT) {
        expect(logs).toContain("[sandbox:docker] configured CA mounted for package registry downloads");
      }
      expect(logs.some((line) => line.includes("networking disabled"))).toBe(true);
      expect(logs.some((line) => line.includes("pnpm-build-ok"))).toBe(true);
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  }, 180_000);
});
