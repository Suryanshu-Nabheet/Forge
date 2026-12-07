import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { blameFile, diffCommit, isBinary } from "@forge/git";

const exec = promisify(execFile);
let gitDir = "";
let workDir = "";
let rootSha = "";
let binarySha = "";
let binaryBlobSha = "";
let largeTextSha = "";
let largeTextBlobSha = "";
let renameSha = "";
let mergeSha = "";

describe("Git commit and blame edge cases", () => {
  beforeAll(async () => {
    gitDir = await mkdtemp(path.join(os.tmpdir(), "forge-special-bare-"));
    workDir = await mkdtemp(path.join(os.tmpdir(), "forge-special-work-"));
    await exec("git", ["init", "--quiet", "--bare", gitDir]);
    await exec("git", ["init", "--quiet", "--initial-branch=main", workDir]);
    await git(["config", "user.name", "Forge Test"]);
    await git(["config", "user.email", "forge-test@example.invalid"]);
    await git(["remote", "add", "origin", gitDir]);

    await writeFile(path.join(workDir, "root.txt"), "first commit\n");
    rootSha = await commit("root commit");
    await git(["push", "--quiet", "origin", "main"]);

    const binary = Buffer.alloc(128 * 1024, 0x61);
    binary.set(Buffer.from("binary\u0000data"), 100);
    await writeFile(path.join(workDir, "asset.bin"), binary);
    binarySha = await commit("add a large binary file");
    binaryBlobSha = (await git(["rev-parse", "HEAD:asset.bin"])).stdout.trim();
    await git(["push", "--quiet", "origin", "main"]);

    await writeFile(path.join(workDir, "large.txt"), `${"x".repeat(600 * 1024)}\n`);
    largeTextSha = await commit("add a large text file");
    largeTextBlobSha = (await git(["rev-parse", "HEAD:large.txt"])).stdout.trim();
    await git(["push", "--quiet", "origin", "main"]);

    await git(["mv", "root.txt", "renamed.txt"]);
    renameSha = await commit("rename the root file");
    await git(["push", "--quiet", "origin", "main"]);

    await git(["checkout", "--quiet", "-b", "feature"]);
    await writeFile(path.join(workDir, "feature.txt"), "feature change\n");
    await commit("add a feature file");
    await git(["push", "--quiet", "-u", "origin", "feature"]);

    await git(["checkout", "--quiet", "main"]);
    await writeFile(path.join(workDir, "main.txt"), "main change\n");
    await commit("add a main file");
    await git(["merge", "--quiet", "--no-ff", "--no-edit", "feature"]);
    mergeSha = (await git(["rev-parse", "HEAD"])).stdout.trim();
    await git(["push", "--quiet", "origin", "main"]);
  }, 120_000);

  afterAll(async () => {
    if (gitDir) await rm(gitDir, { recursive: true, force: true });
    if (workDir) await rm(workDir, { recursive: true, force: true });
  });

  it("renders root, rename, and first-parent merge diffs with their real status", async () => {
    const rootDiff = await diffCommit(gitDir, rootSha);
    expect(rootDiff).toMatchObject([{ path: "root.txt", oldPath: null, newPath: "root.txt", status: "added" }]);

    const renameDiff = await diffCommit(gitDir, renameSha);
    expect(renameDiff).toMatchObject([{ path: "renamed.txt", oldPath: "root.txt", newPath: "renamed.txt", status: "renamed" }]);

    const mergeParents = (await git(["rev-list", "--parents", "-n", "1", mergeSha])).stdout.trim().split(/\s+/);
    expect(mergeParents).toHaveLength(3);
    const mergeDiff = await diffCommit(gitDir, mergeSha);
    expect(mergeDiff.map((file) => file.path)).toContain("feature.txt");
  });

  it("recognizes large binary and text blobs without buffering the entire blob", async () => {
    const binaryDiff = await diffCommit(gitDir, binarySha);
    expect(binaryDiff).toMatchObject([{ path: "asset.bin", isBinary: true, hunks: [] }]);
    await expect(isBinary(gitDir, binaryBlobSha)).resolves.toBe(true);
    await expect(isBinary(gitDir, largeTextBlobSha)).resolves.toBe(false);
  });

  it("declines blame output for a text blob above the configured display limit", async () => {
    await expect(blameFile(gitDir, largeTextSha, "large.txt")).resolves.toBeNull();
  });
});

async function git(args: string[]) {
  return exec("git", args, { cwd: workDir });
}

async function commit(message: string): Promise<string> {
  await git(["add", "--all"]);
  await git(["commit", "--quiet", "-m", message]);
  return (await git(["rev-parse", "HEAD"])).stdout.trim();
}
