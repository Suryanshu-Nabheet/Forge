import { describe, expect, it } from "vitest";
import { reconcileOpenPullRequestCount } from "../src/components/repo-tab-counts";

describe("repository pull-request tab count reconciliation", () => {
  it("keeps the optimistic count when refresh props are stale", () => {
    expect(reconcileOpenPullRequestCount(1, 0, -1, true)).toEqual({ count: 0, pendingDelta: -1 });
  });

  it("clears the pending adjustment once server props catch up", () => {
    expect(reconcileOpenPullRequestCount(0, 0, -1, true)).toEqual({ count: 0, pendingDelta: 0 });
  });

  it("drops pending adjustments when the user switches repositories", () => {
    expect(reconcileOpenPullRequestCount(3, 0, -1, false)).toEqual({ count: 3, pendingDelta: 0 });
  });

  it("never displays a negative open count", () => {
    expect(reconcileOpenPullRequestCount(0, 0, -1, true)).toEqual({ count: 0, pendingDelta: 0 });
  });
});
