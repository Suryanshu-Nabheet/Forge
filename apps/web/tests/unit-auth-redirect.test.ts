import { describe, expect, it } from "vitest";
import { safePostLoginPath } from "../src/client/auth-redirect";

describe("safePostLoginPath", () => {
  const origin = "https://forge.example";

  it("keeps an internal path and its query string", () => {
    expect(safePostLoginPath("/notifications?view=unread", origin)).toBe("/notifications?view=unread");
  });

  it("sends missing, absolute, and protocol-relative destinations to the home page", () => {
    expect(safePostLoginPath(null, origin)).toBe("/");
    expect(safePostLoginPath("https://evil.example/steal", origin)).toBe("/");
    expect(safePostLoginPath("//evil.example/steal", origin)).toBe("/");
  });

  it("rejects a backslash destination that URL parsing treats as another host", () => {
    expect(safePostLoginPath("/\\evil.example/path", origin)).toBe("/");
  });
});
