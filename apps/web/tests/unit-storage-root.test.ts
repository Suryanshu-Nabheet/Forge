import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { storageRoot } from "@forge/git";

const originalStorageRoot = process.env.FORGE_STORAGE_ROOT;
const originalCwd = process.cwd();
const ROOT = path.resolve(originalCwd, "../..");

afterEach(() => {
  if (originalStorageRoot === undefined) delete process.env.FORGE_STORAGE_ROOT;
  else process.env.FORGE_STORAGE_ROOT = originalStorageRoot;
  process.chdir(originalCwd);
});

describe("storage root resolution", () => {
  it("keeps absolute paths unchanged", () => {
    process.env.FORGE_STORAGE_ROOT = "/var/lib/forge-data";
    expect(storageRoot()).toBe("/var/lib/forge-data");
  });

  it("resolves monorepo-relative paths from the workspace root", () => {
    process.env.FORGE_STORAGE_ROOT = "apps/web/data";
    expect(storageRoot()).toBe(path.join(ROOT, "apps/web/data"));
    process.chdir(path.join(ROOT, "apps/web"));
    expect(storageRoot()).toBe(path.join(ROOT, "apps/web/data"));
  });

  it("resolves plain relative paths from the process cwd", () => {
    process.env.FORGE_STORAGE_ROOT = "data";
    expect(storageRoot()).toBe(path.resolve(originalCwd, "data"));
  });
});
