import { describe, expect, it } from "vitest";
import { parseBranchPageResponse } from "../src/components/branch-page-response";

describe("branch page response parsing", () => {
  it("accepts valid pages and an empty terminal page", () => {
    expect(parseBranchPageResponse({ branches: ["main", "feature/ui"], nextCursor: "next-page" }))
      .toEqual({ branches: ["main", "feature/ui"], nextCursor: "next-page" });
    expect(parseBranchPageResponse({ branches: [], nextCursor: null }))
      .toEqual({ branches: [], nextCursor: null });
  });

  it("rejects malformed page shapes, branch names, cursors, duplicates, and oversized pages", () => {
    const invalidPages: unknown[] = [
      null,
      [],
      { nextCursor: null },
      { branches: "main", nextCursor: null },
      { branches: ["main", 42], nextCursor: null },
      { branches: [""], nextCursor: null },
      { branches: ["main", "main"], nextCursor: null },
      { branches: ["main"], nextCursor: "" },
      { branches: ["main"], nextCursor: 2 },
      { branches: Array.from({ length: 51 }, (_, index) => `branch-${index}`), nextCursor: null },
    ];

    for (const page of invalidPages) expect(parseBranchPageResponse(page)).toBeNull();
  });
});
