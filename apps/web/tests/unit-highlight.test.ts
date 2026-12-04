import { describe, expect, it } from "vitest";
import { highlightCode } from "../src/server/highlight";

describe("code viewer highlighting", () => {
  it("adds stable line anchors and colors for both themes", async () => {
    const html = await highlightCode("const answer = 42;\nreturn answer;", "typescript");
    expect(html).toContain('id="L1"');
    expect(html).toContain('href="#L1"');
    expect(html).toContain('aria-label="Line 1"');
    expect(html).toContain('id="L2"');
    expect(html).toContain("--shiki-light:");
    expect(html).toContain("--shiki-dark:");
  });

  it("does not highlight unsupported file types", async () => {
    await expect(highlightCode("plain text", "")).resolves.toBe("");
  });
});
