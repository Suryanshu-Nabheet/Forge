import { beforeAll, afterAll, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { initBareRepo, searchTreePaths } from "@forge/git";

const exec = promisify(execFile);
const repoRoot = path.join(tmpdir(), `forge-file-finder-${process.pid}`);
const workRoot = await mkdtemp(path.join(tmpdir(), "forge-file-finder-work-"));
const previousStorageRoot = process.env.FORGE_STORAGE_ROOT;
let gitDir = "";
let commitSha = "";

beforeAll(async () => {
  process.env.FORGE_STORAGE_ROOT = repoRoot;
  gitDir = await initBareRepo("finder-test", "files");
  const work = path.join(workRoot, "checkout");
  await exec("git", ["clone", "-q", gitDir, work]);
  await mkdir(path.join(work, "src"), { recursive: true });
  await mkdir(path.join(work, "docs"), { recursive: true });
  await writeFile(path.join(work, "README.md"), "Repository overview\n");
  await writeFile(path.join(work, "src", "engine.ts"), "export const engine = true;\n");
  await writeFile(path.join(work, "src", "engine.test.ts"), "test('engine', () => {});\n");
  await writeFile(path.join(work, "docs", "engine guide.md"), "Engine guide\n");
  await exec("git", ["-C", work, "add", "--all"]);
  await exec("git", ["-C", work, "-c", "user.name=File Finder Test", "-c", "user.email=file-finder@example.test", "commit", "-q", "-m", "seed files"]);
  await exec("git", ["-C", work, "push", "-q", gitDir, "HEAD:refs/heads/main"]);
  commitSha = (await exec("git", ["--git-dir", gitDir, "rev-parse", "main"])).stdout.trim();
}, 30_000);

afterAll(async () => {
  await rm(repoRoot, { recursive: true, force: true });
  await rm(workRoot, { recursive: true, force: true });
  if (previousStorageRoot === undefined) delete process.env.FORGE_STORAGE_ROOT;
  else process.env.FORGE_STORAGE_ROOT = previousStorageRoot;
});

describe("repository file path search", () => {
  it("finds matching paths across nested folders without case sensitivity", async () => {
    const result = await searchTreePaths(gitDir, commitSha, "ENGINE");
    expect(result).toEqual({
      paths: ["docs/engine guide.md", "src/engine.test.ts", "src/engine.ts"],
      directories: [],
      truncated: false,
    });
  });

  it("returns matching directories as navigable results", async () => {
    const result = await searchTreePaths(gitDir, commitSha, "src");
    expect(result).toEqual({
      paths: ["src/engine.test.ts", "src/engine.ts"],
      directories: ["src"],
      truncated: false,
    });
  });

  it("caps results and reports when more matches exist", async () => {
    const result = await searchTreePaths(gitDir, commitSha, "engine", 2);
    expect(result.paths).toHaveLength(2);
    expect(result.truncated).toBe(true);
  });

  it("returns no paths for an empty query", async () => {
    await expect(searchTreePaths(gitDir, commitSha, "   ")).resolves.toEqual({ paths: [], directories: [], truncated: false });
  });
});
