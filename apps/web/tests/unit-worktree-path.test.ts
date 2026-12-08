import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { safeWorktreePath } from "../src/server/worktree-path";

describe("safe worktree paths", () => {
  let root: string;
  let outside: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "forge-worktree-root-"));
    outside = await mkdtemp(path.join(tmpdir(), "forge-worktree-outside-"));
  });

  afterEach(async () => {
    await Promise.all([
      rm(root, { recursive: true, force: true }),
      rm(outside, { recursive: true, force: true }),
    ]);
  });

  it("allows a regular nested repository path", async () => {
    await mkdir(path.join(root, "docs", "intents"), { recursive: true });
    const destination = await safeWorktreePath(root, "docs/intents/intent.md");

    expect(destination).toBe(path.join(root, "docs", "intents", "intent.md"));
    await writeFile(destination!, "intent content");
  });

  it("rejects paths that resolve outside the worktree", async () => {
    expect(await safeWorktreePath(root, "../outside.md")).toBeNull();
    expect(await safeWorktreePath(root, "/tmp/outside.md")).toBeNull();
    expect(await safeWorktreePath(root, "C:\\outside.md")).toBeNull();
    expect(await safeWorktreePath(root, "\\\\server\\share\\outside.md")).toBeNull();
  });

  it("rejects a symlinked parent without writing outside the worktree", async () => {
    await symlink(outside, path.join(root, "docs"), "dir");

    expect(await safeWorktreePath(root, "docs/intent.md")).toBeNull();
    expect(await readdir(outside)).toEqual([]);
  });

  it("rejects a symlink at the destination, including a dangling link", async () => {
    await mkdir(path.join(root, "docs"));
    await symlink(path.join(outside, "intent.md"), path.join(root, "docs", "intent.md"));

    expect(await safeWorktreePath(root, "docs/intent.md")).toBeNull();
    expect(await readdir(outside)).toEqual([]);
  });

  it("rejects a regular file used as a parent directory", async () => {
    await writeFile(path.join(root, "docs"), "not a directory");

    expect(await safeWorktreePath(root, "docs/intent.md")).toBeNull();
  });
});
