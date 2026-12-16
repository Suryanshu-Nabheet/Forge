import { describe, expect, it } from "vitest";
import { InvalidImplementationPlanResponseError, parseImplementationPlan } from "@forge/ai";

const validPlan = {
  overview: "Add a robust feature.",
  filesToCreate: [{ path: "src/feature.ts", purpose: "Feature module" }],
  filesToModify: [],
  steps: ["Implement and test the feature."],
  acceptanceCriteria: ["Tests pass."],
  risks: ["The existing API may need migration."],
  branchName: "i-robust-feature",
};

describe("AI implementation plan parsing", () => {
  it("accepts a complete, bounded plan", () => {
    expect(parseImplementationPlan(JSON.stringify(validPlan), "Fallback")).toEqual(validPlan);
  });

  it.each([
    ["truncated JSON", '{"overview":"unfinished"'],
    ["non-object JSON", "[]"],
    ["missing actionable steps", JSON.stringify({ ...validPlan, steps: [] })],
    ["unsafe generated path", JSON.stringify({ ...validPlan, filesToCreate: [{ path: "../../outside.md", purpose: "escape" }] })],
    ["invalid branch name", JSON.stringify({ ...validPlan, branchName: "--upload-pack=bad" })],
    ["oversized list item", JSON.stringify({ ...validPlan, steps: ["x".repeat(1_001)] })],
  ])("rejects %s", (_label, response) => {
    expect(() => parseImplementationPlan(response, "Fallback")).toThrow(InvalidImplementationPlanResponseError);
  });

  it("rejects oversized provider output before parsing it", () => {
    expect(() => parseImplementationPlan(" ".repeat(32_001), "Fallback")).toThrow(InvalidImplementationPlanResponseError);
  });

  it("does not include malformed provider content in the validation error", () => {
    try {
      parseImplementationPlan('{"overview":"' + "provider-secret".repeat(100) + '"}', "Fallback");
      throw new Error("expected invalid response");
    } catch (error) {
      expect(error).toBeInstanceOf(InvalidImplementationPlanResponseError);
      expect((error as Error).message).not.toContain("provider-secret");
      expect((error as Error).message.length).toBeLessThan(100);
    }
  });
});
