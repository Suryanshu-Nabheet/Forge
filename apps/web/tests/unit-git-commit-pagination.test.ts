import { execFile, spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { revListCommits } from "@forge/git";

const exec = promisify(execFile);
let root = "";
let gitDir = "";
let head = "";

function importCommits(stream: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", ["--git-dir", gitDir, "fast-import"], { stdio: ["pipe", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`git fast-import failed (${code}): ${stderr.trim()}`));
    });
    child.stdin.end(stream);
  });
}

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "forge-commit-pagination-"));
  gitDir = path.join(root, "history.git");
  await exec("git", ["init", "--bare", "--initial-branch=main", gitDir]);
  let stream = "";
  for (let i = 1; i <= 205; i++) {
    const message = `commit ${i}\n`;
    const timestamp = 1_700_000_000 + i;
    stream += `commit refs/heads/main\nmark :${i}\n`;
    stream += `author Pagination Test <pagination@example.invalid> ${timestamp} +0000\n`;
    stream += `committer Pagination Test <pagination@example.invalid> ${timestamp} +0000\n`;
    stream += `data ${Buffer.byteLength(message)}\n${message}\n`;
    if (i > 1) stream += `from :${i - 1}\n`;
  }
  await importCommits(stream);
  head = (await exec("git", ["--git-dir", gitDir, "rev-parse", "refs/heads/main"])).stdout.trim();
}, 30_000);

afterAll(async () => {
  if (root) await rm(root, { recursive: true, force: true });
});

describe("Git commit history pagination", () => {
  it("returns contiguous newest, middle, and oldest pages", async () => {
    const latest = await revListCommits(gitDir, head, 101);
    const middle = await revListCommits(gitDir, head, 101, 100);
    const oldest = await revListCommits(gitDir, head, 101, 200);

    expect(latest).toHaveLength(101);
    expect(latest[0]?.message).toBe("commit 205");
    expect(latest[99]?.message).toBe("commit 106");
    expect(middle).toHaveLength(101);
    expect(middle[0]?.message).toBe("commit 105");
    expect(middle[99]?.message).toBe("commit 6");
    expect(oldest).toHaveLength(5);
    expect(oldest[0]?.message).toBe("commit 5");
    expect(oldest[4]?.message).toBe("commit 1");

    const visiblePages = [...latest.slice(0, 100), ...middle.slice(0, 100), ...oldest];
    expect(new Set(visiblePages.map((commit) => commit.sha)).size).toBe(205);
  });
});
