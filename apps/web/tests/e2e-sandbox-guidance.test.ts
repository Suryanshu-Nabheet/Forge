import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runDockerBuild } from "@forge/sandbox";

const exec = promisify(execFile);
const originalStorageRoot = process.env.FORGE_STORAGE_ROOT;
let tempRoot = "";

afterEach(async () => {
  if (originalStorageRoot === undefined) delete process.env.FORGE_STORAGE_ROOT;
  else process.env.FORGE_STORAGE_ROOT = originalStorageRoot;
  if (tempRoot) await rm(tempRoot, { recursive: true, force: true });
  tempRoot = "";
});

describe("PR build compatibility guidance", () => {
  it("tells Yarn users how to switch to a supported lockfile", async () => {
    const { result, logs } = await runBuild({
      "package.json": packageJson(),
      "yarn.lock": "# yarn lockfile\n",
    });

    expect(result.ok).toBe(false);
    expect(result.output).toContain("Yarn lockfiles (yarn.lock) are not supported");
    expect(result.output).toContain("Switch to npm (package-lock.json or npm-shrinkwrap.json) or pnpm (pnpm-lock.yaml)");
    expect(logs.some((line) => line.includes(result.output))).toBe(true);
  });

  it("names Bun lockfiles in the same actionable guidance", async () => {
    const { result } = await runBuild({
      "package.json": packageJson(),
      "bun.lockb": "Bun lockfile\n",
    });

    expect(result.output).toContain("Bun lockfiles (bun.lockb) are not supported");
    expect(result.output).toContain("remove the old lockfile, and push again");
  });

  it("lists every lockfile when a repository has a mixed setup", async () => {
    const { result } = await runBuild({
      "package.json": packageJson(),
      "package-lock.json": "{}\n",
      "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
      "bun.lock": "Bun lockfile\n",
    });

    expect(result.output).toContain("package-lock.json, pnpm-lock.yaml, bun.lock");
    expect(result.output).toContain("Keep one supported lockfile");
  });

  it("explains private registry restrictions and points to configured CI", async () => {
    const { result } = await runBuild({
      "package.json": JSON.stringify({
        name: "private-dependency-fixture",
        version: "1.0.0",
        dependencies: { "private-package": "https://packages.example.test/private-package.tgz" },
      }),
    });

    expect(result.output).toContain("Forge PR builds only fetch public packages from registry.npmjs.org");
    expect(result.output).toContain("run the build in your CI with its required credentials and network rules");
  });

  it("explains why repository Dockerfiles are blocked and what to use instead", async () => {
    const { result } = await runBuild({
      "package.json": packageJson(),
      Dockerfile: "FROM node:22\n",
    });

    expect(result.output).toContain("do not build repository Dockerfiles");
    expect(result.output).toContain("Add an npm or pnpm build script, or run the Dockerfile build in your own CI");
  });
});

function packageJson(): string {
  return JSON.stringify({ name: "compatibility-fixture", version: "1.0.0", scripts: { build: "echo ok" } });
}

async function runBuild(files: Record<string, string>): Promise<{ result: Awaited<ReturnType<typeof runDockerBuild>>; logs: string[] }> {
  tempRoot = await mkdtemp(path.join(tmpdir(), "forge-build-guidance-"));
  const workDir = path.join(tempRoot, "work");
  const gitDir = path.join(tempRoot, "repo.git");
  await mkdir(workDir, { recursive: true });
  for (const [name, contents] of Object.entries(files)) {
    const filePath = path.join(workDir, name);
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, contents);
  }
  await exec("git", ["init", "--quiet", workDir]);
  await exec("git", ["-C", workDir, "config", "user.name", "Forge test"]);
  await exec("git", ["-C", workDir, "config", "user.email", "forge-test@example.invalid"]);
  await exec("git", ["-C", workDir, "add", "."]);
  await exec("git", ["-C", workDir, "commit", "--quiet", "-m", "build compatibility fixture"]);
  await exec("git", ["init", "--bare", "--quiet", gitDir]);
  await exec("git", ["-C", workDir, "remote", "add", "origin", gitDir]);
  await exec("git", ["-C", workDir, "push", "--quiet", "origin", "HEAD:refs/heads/main"]);
  const { stdout } = await exec("git", ["-C", workDir, "rev-parse", "HEAD"]);

  process.env.FORGE_STORAGE_ROOT = path.join(tempRoot, "storage");
  const logs: string[] = [];
  const result = await runDockerBuild({
    gitDir,
    commitSha: stdout.trim(),
    onLog: (line) => logs.push(line),
  });
  return { result, logs };
}
