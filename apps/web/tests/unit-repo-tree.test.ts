import { describe, expect, it } from "vitest";
import { fileTreeIconKind, sortTreeEntries } from "../src/components/repo-tree";

describe("repository file icons", () => {
  it("recognizes common source extensions and build files", () => {
    expect(fileTreeIconKind("src/App.vue")).toBe("code");
    expect(fileTreeIconKind("Dockerfile")).toBe("code");
    expect(fileTreeIconKind("Makefile")).toBe("code");
  });

  it("recognizes configuration and hidden files by name", () => {
    expect(fileTreeIconKind(".env.production")).toBe("config");
    expect(fileTreeIconKind("package.json")).toBe("config");
    expect(fileTreeIconKind("pnpm-lock.yaml")).toBe("config");
  });

  it("distinguishes documentation, media, archives, and unknown files", () => {
    expect(fileTreeIconKind("README")).toBe("text");
    expect(fileTreeIconKind(".gitignore")).toBe("text");
    expect(fileTreeIconKind("assets/photo.avif")).toBe("image");
    expect(fileTreeIconKind("recording.opus")).toBe("audio");
    expect(fileTreeIconKind("release.tar.zst")).toBe("archive");
    expect(fileTreeIconKind("binary.custom")).toBe("file");
  });

  it("puts folders first and orders file names naturally", () => {
    const entries = [
      { path: "file10.ts", type: "blob" },
      { path: "README.md", type: "blob" },
      { path: "src", type: "tree" },
      { path: "file2.ts", type: "blob" },
      { path: "docs", type: "tree" },
    ];

    expect(sortTreeEntries(entries).map((entry) => entry.path)).toEqual([
      "docs", "src", "file2.ts", "file10.ts", "README.md",
    ]);
    expect(entries[0]?.path).toBe("file10.ts");
  });
});
