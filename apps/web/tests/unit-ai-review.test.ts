import { describe, expect, it } from "vitest";
import { InvalidReviewResponseError, parseReviewAnalysis } from "@forge/ai";

const validReview = {
  summary: "One issue needs attention.",
  riskScore: 25,
  findings: [{
    path: "src/auth.ts",
    line: 4,
    side: "new",
    severity: "warning",
    category: "security",
    title: "Validate the token.",
    detail: "The token is accepted without validation.",
    suggestion: "Validate it before use.",
  }],
  missingTestsFor: ["src/auth.ts"],
};

describe("AI review response parsing", () => {
  it("accepts a complete valid response", () => {
    expect(parseReviewAnalysis(JSON.stringify(validReview))).toEqual({ ...validReview, mode: "claude" });
  });

  it.each([
    ["truncated JSON", '{"summary":"unfinished"'],
    ["non-object JSON", "[]"],
    ["missing findings", JSON.stringify({ ...validReview, findings: undefined })],
    ["invalid risk score", JSON.stringify({ ...validReview, riskScore: 101 })],
    ["invalid finding shape", JSON.stringify({ ...validReview, findings: [{ ...validReview.findings[0], severity: "blocker" }] })],
    ["mixed valid and malformed findings", JSON.stringify({ ...validReview, findings: [validReview.findings[0], {}] })],
    ["oversized finding list", JSON.stringify({ ...validReview, findings: Array.from({ length: 201 }, () => validReview.findings[0]) })],
  ])("rejects %s without returning partial output", (_label, response) => {
    expect(() => parseReviewAnalysis(response)).toThrow(InvalidReviewResponseError);
  });

  it("rejects oversized provider output before parsing", () => {
    expect(() => parseReviewAnalysis(" ".repeat(64_001))).toThrow(/exceeded limits/);
  });

  it("keeps validation errors bounded and free of provider content", () => {
    try {
      parseReviewAnalysis(JSON.stringify({ ...validReview, findings: [{ ...validReview.findings[0], detail: "secret".repeat(2_000) }] }));
      throw new Error("expected invalid response");
    } catch (error) {
      expect(error).toBeInstanceOf(InvalidReviewResponseError);
      expect((error as Error).message.length).toBeLessThan(100);
      expect((error as Error).message).not.toContain("secret");
    }
  });
});
