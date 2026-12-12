import { describe, expect, it } from "vitest";
import {
  encodeBranchCursor,
  parseBranchCursor,
  parseBranchPageSize,
  parseBranchSearchQuery,
} from "../src/server/branch-pagination";

describe("branch pagination cursors", () => {
  it("round-trips branch names containing separators and non-ASCII text", () => {
    const cursor = { direction: "after" as const, name: "release/über-2" };
    expect(parseBranchCursor(encodeBranchCursor(cursor))).toEqual(cursor);
    expect(parseBranchCursor(undefined)).toBeUndefined();
  });

  it("rejects malformed and structurally invalid cursors", () => {
    const invalid = [
      "",
      "not-base64!",
      "A".repeat(4097),
      Buffer.from("{").toString("base64url"),
      Buffer.from(JSON.stringify({ direction: "sideways", name: "main" })).toString("base64url"),
      Buffer.from(JSON.stringify({ direction: "before", name: "" })).toString("base64url"),
      Buffer.from(JSON.stringify({ direction: "after", name: "main", admin: true })).toString("base64url"),
    ];
    for (const value of invalid) expect(() => parseBranchCursor(value)).toThrow("Invalid branch cursor");
  });
});

describe("branch page size", () => {
  it("defaults to fifty and accepts bounded positive integers", () => {
    expect(parseBranchPageSize(undefined)).toBe(50);
    expect(parseBranchPageSize("1")).toBe(1);
    expect(parseBranchPageSize("100")).toBe(100);
  });

  it("rejects malformed and out-of-range values", () => {
    for (const value of ["", "0", "101", "2.5", "1e2", "-1"]) {
      expect(parseBranchPageSize(value)).toBeNull();
    }
  });
});

describe("branch search query", () => {
  it("trims queries and enforces a UTF-8 byte limit", () => {
    expect(parseBranchSearchQuery(undefined)).toBe("");
    expect(parseBranchSearchQuery("  feature/search  ")).toBe("feature/search");
    expect(parseBranchSearchQuery("é".repeat(128))).toBe("é".repeat(128));
    expect(parseBranchSearchQuery("é".repeat(129))).toBeNull();
  });
});
