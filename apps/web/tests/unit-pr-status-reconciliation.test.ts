import { describe, expect, it } from "vitest";
import { isOptimisticPrStatusAhead } from "../src/components/pr-status-reconciliation";

describe("pull request status reconciliation", () => {
  it("keeps a successful action visible while an older refresh is in flight", () => {
    expect(isOptimisticPrStatusAhead("2026-12-07T09:25:37.691Z", "2026-12-07T09:25:37.238Z")).toBe(true);
  });

  it("accepts server state once it reaches the mutation version", () => {
    expect(isOptimisticPrStatusAhead("2026-12-07T09:25:37.691Z", "2026-12-07T09:25:37.691Z")).toBe(false);
  });

  it("accepts a newer server state that superseded the mutation", () => {
    expect(isOptimisticPrStatusAhead("2026-12-07T09:25:37.691Z", "2026-12-07T09:25:38.001Z")).toBe(false);
  });

  it("falls back to exact matching for non-date versions", () => {
    expect(isOptimisticPrStatusAhead("request-2", "request-1")).toBe(true);
    expect(isOptimisticPrStatusAhead("request-2", "request-2")).toBe(false);
  });
});
