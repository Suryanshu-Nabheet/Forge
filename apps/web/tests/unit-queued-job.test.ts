import { describe, expect, it, vi } from "vitest";
import {
  InvalidQueuedJobError,
  JOB_QUEUE_NAMES,
  enqueue,
  jobRunType,
  parseQueuedJob,
} from "@forge/jobs";

const sha = "a".repeat(40);
const validRecovery = {
  repoId: 1,
  org: "forge",
  repo: "sample-repo",
  branch: "feature/recovery",
  expectedSha: sha,
  actorId: 2,
  actorHandle: "ada",
  recoveryId: "recovery-1",
};

describe("persisted job queue validation", () => {
  it("accepts every supported queue with its expected payload", () => {
    expect(JOB_QUEUE_NAMES).toEqual([
      "pr_review",
      "semantic_index",
      "qa_answer",
      "intent_plan",
      "preview_build",
      "branch_delete_reconcile",
    ]);
    expect(parseQueuedJob("pr_review", { repoId: 1, prId: 2 })).toEqual({
      queue: "pr_review",
      payload: { repoId: 1, prId: 2 },
    });
    expect(parseQueuedJob("semantic_index", { repoId: 1, branch: "main", commitSha: sha })).toEqual({
      queue: "semantic_index",
      payload: { repoId: 1, branch: "main", commitSha: sha },
    });
    expect(parseQueuedJob("qa_answer", { repoId: 1, branch: "main", question: "Where is auth?", askerId: null })).toEqual({
      queue: "qa_answer",
      payload: { repoId: 1, branch: "main", question: "Where is auth?", askerId: null },
    });
    expect(parseQueuedJob("intent_plan", { repoId: 1, intentId: 2 })).toEqual({
      queue: "intent_plan",
      payload: { repoId: 1, intentId: 2 },
    });
    expect(parseQueuedJob("preview_build", { repoId: 1, prId: 2, commitSha: sha, branch: "feature/ui" })).toEqual({
      queue: "preview_build",
      payload: { repoId: 1, prId: 2, commitSha: sha, branch: "feature/ui" },
    });
    expect(parseQueuedJob("branch_delete_reconcile", validRecovery)).toEqual({
      queue: "branch_delete_reconcile",
      payload: validRecovery,
    });
  });

  it.each([
    ["pr_review", { repoId: 0, prId: 2 }],
    ["semantic_index", { repoId: 1, branch: "main", commitSha: "bad-sha" }],
    ["qa_answer", { repoId: 1, branch: "main", question: "?", askerId: -1 }],
    ["intent_plan", { repoId: 1, intentId: "2" }],
    ["preview_build", { repoId: 1, prId: 2, commitSha: sha, branch: " " }],
    ["branch_delete_reconcile", { ...validRecovery, actorHandle: "" }],
  ] as Array<[string, unknown]>)("rejects invalid %s payloads", (queue, payload) => {
    expect(() => parseQueuedJob(queue, payload)).toThrow(InvalidQueuedJobError);
  });

  it("rejects non-object payloads and unknown queue names with clear diagnostics", () => {
    expect(() => parseQueuedJob("intent_plan", null)).toThrow("payload must be a JSON object");
    expect(() => parseQueuedJob("unexpected_queue", {})).toThrow('unknown job queue "unexpected_queue"');
  });

  it("maps unknown queue names to a safe observable run type", () => {
    expect(jobRunType("branch_delete_reconcile")).toBe("branch_delete_reconcile");
    expect(jobRunType("unrecognized")).toBe("unknown");
  });

  it("rejects malformed jobs before enqueue writes to the database", async () => {
    const insert = vi.fn();
    const database = { insert } as never;

    await expect(enqueue("semantic_index", {
      repoId: 1,
      branch: "main",
      commitSha: "bad-sha",
    } as never, database)).rejects.toThrow(InvalidQueuedJobError);
    expect(insert).not.toHaveBeenCalled();
  });
});
