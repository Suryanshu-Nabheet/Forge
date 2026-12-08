import type { JobPayload, JobPayloadMap, JobRunType } from "@forge/shared";
import { parseBranchDeletionRecovery } from "./branch-deletion";

export const JOB_QUEUE_NAMES = [
  "pr_review",
  "semantic_index",
  "qa_answer",
  "intent_plan",
  "preview_build",
  "branch_delete_reconcile",
] as const;

export type JobQueueName = keyof JobPayloadMap;

export type QueuedJob = {
  [K in JobQueueName]: { queue: K; payload: JobPayload<K> }
}[JobQueueName];

export class InvalidQueuedJobError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidQueuedJobError";
  }
}

export function isJobQueueName(value: string): value is JobQueueName {
  return (JOB_QUEUE_NAMES as readonly string[]).includes(value);
}

/** Map unknown persisted queue names to an observable run type without a type cast. */
export function jobRunType(queue: string): JobRunType {
  return isJobQueueName(queue) ? queue : "unknown";
}

/** Validate database-backed queue data before passing it to job handlers. */
export function parseQueuedJob(queue: string, value: unknown): QueuedJob {
  if (!isJobQueueName(queue)) {
    throw new InvalidQueuedJobError(`unknown job queue ${JSON.stringify(queue.slice(0, 100))}`);
  }
  const payload = asRecord(value);
  if (!payload) invalid(queue, "payload must be a JSON object");

  switch (queue) {
    case "pr_review":
      return { queue, payload: { repoId: positiveId(payload, "repoId", queue), prId: positiveId(payload, "prId", queue) } };
    case "semantic_index":
      return {
        queue,
        payload: {
          repoId: positiveId(payload, "repoId", queue),
          branch: nonEmptyString(payload, "branch", queue),
          commitSha: commitSha(payload, queue),
        },
      };
    case "qa_answer": {
      const askerId = payload.askerId;
      if (askerId !== null && (typeof askerId !== "number" || !Number.isSafeInteger(askerId) || askerId < 1)) {
        invalid(queue, "askerId must be a positive integer or null");
      }
      return {
        queue,
        payload: {
          repoId: positiveId(payload, "repoId", queue),
          branch: nonEmptyString(payload, "branch", queue),
          question: nonEmptyString(payload, "question", queue),
          askerId,
        },
      };
    }
    case "intent_plan":
      return { queue, payload: { repoId: positiveId(payload, "repoId", queue), intentId: positiveId(payload, "intentId", queue) } };
    case "preview_build":
      return {
        queue,
        payload: {
          repoId: positiveId(payload, "repoId", queue),
          prId: positiveId(payload, "prId", queue),
          commitSha: commitSha(payload, queue),
          branch: nonEmptyString(payload, "branch", queue),
        },
      };
    case "branch_delete_reconcile":
      try {
        return { queue, payload: parseBranchDeletionRecovery(payload) };
      } catch (error) {
        invalid(queue, error instanceof Error ? error.message : "invalid recovery payload");
      }
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function positiveId(payload: Record<string, unknown>, field: string, queue: string): number {
  const value = payload[field];
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    invalid(queue, `${field} must be a positive integer`);
  }
  return value;
}

function nonEmptyString(payload: Record<string, unknown>, field: string, queue: string): string {
  const value = payload[field];
  if (typeof value !== "string" || value.trim().length === 0) invalid(queue, `${field} must be a non-empty string`);
  return value;
}

function commitSha(payload: Record<string, unknown>, queue: string): string {
  const value = payload.commitSha;
  if (typeof value !== "string" || !/^(?:[a-f\d]{40}|[a-f\d]{64})$/i.test(value)) {
    invalid(queue, "commitSha must be a 40 or 64 character hexadecimal object id");
  }
  return value;
}

function invalid(queue: string, reason: string): never {
  throw new InvalidQueuedJobError(`invalid ${JSON.stringify(queue)} job payload: ${reason}`);
}
