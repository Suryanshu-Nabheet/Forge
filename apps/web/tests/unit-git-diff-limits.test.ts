import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { DIFF_LIMITS, diffFromEmpty, DiffTooLargeError } from "@forge/git";

const exec = promisify(execFile);

describe("bounded Git diff commands", () => {
  it("maps a real Git stdout buffer overflow to a clear limit error", async () => {
    const gitDir = await mkdtemp(path.join(os.tmpdir(), "forge-diff-limit-bare-"));
    const workDir = await mkdtemp(path.join(os.tmpdir(), "forge-diff-limit-work-"));
    try {
      await exec("git", ["init", "--bare", "-q", gitDir]);
      await exec("git", ["init", "-q"], { cwd: workDir });
      await exec("git", ["config", "user.name", "Forge Test"], { cwd: workDir });
      await exec("git", ["config", "user.email", "forge-test@example.invalid"], { cwd: workDir });
      await writeFile(path.join(workDir, "large.txt"), `${"x".repeat(DIFF_LIMITS.outputBytes + 1024)}\n`);
      await exec("git", ["add", "large.txt"], { cwd: workDir });
      await exec("git", ["commit", "-q", "-m", "add a large file"], { cwd: workDir });
      const { stdout } = await exec("git", ["rev-parse", "HEAD"], { cwd: workDir });
      await exec("git", ["--git-dir", gitDir, "fetch", "--quiet", workDir, stdout.trim()]);

      let error: unknown;
      try {
        await diffFromEmpty(gitDir, stdout.trim());
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(DiffTooLargeError);
      expect(error).toMatchObject({ reason: "output" });
    } finally {
      await rm(gitDir, { recursive: true, force: true });
      await rm(workDir, { recursive: true, force: true });
    }
  }, 120_000);
});
