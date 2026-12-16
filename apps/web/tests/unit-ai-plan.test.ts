import { describe, expect, it } from "vitest";
import { parseImplementationPlan } from "@forge/ai";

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
    expect(() => parseImplementationPlan(response, "Fallback")).toThrow();
  });

  it("rejects oversized provider output before parsing it", () => {
    expect(() => parseImplementationPlan(" ".repeat(32_001), "Fallback")).toThrow(/32 KB limit/);
  });
});
