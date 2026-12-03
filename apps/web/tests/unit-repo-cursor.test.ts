import { describe, expect, it } from "vitest";
import { encodeRepoCursor, parseRepoCursor } from "../src/server/repo-cursor";

describe("repository list cursors", () => {
  it("round-trips exact timestamp text and a repository id", () => {
    const cursor = { updatedAt: "2026-12-03 12:34:56.123456+00", id: 42 };
    expect(parseRepoCursor(encodeRepoCursor(cursor))).toEqual(cursor);
  });

  it("rejects malformed, oversized, and structurally invalid cursors", () => {
    const invalid = [
      "not-base64!",
      "A".repeat(257),
      Buffer.from(JSON.stringify({ updatedAt: "not a timestamp", id: 1 })).toString("base64url"),
      Buffer.from(JSON.stringify({ updatedAt: "2026-12-03T00:00:00Z", id: 0 })).toString("base64url"),
      Buffer.from(JSON.stringify({ updatedAt: "2026-12-03T00:00:00Z", id: 1.5 })).toString("base64url"),
    ];

    for (const value of invalid) expect(parseRepoCursor(value)).toBeUndefined();
    expect(parseRepoCursor(undefined)).toBeUndefined();
  });
});
