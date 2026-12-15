import { timingSafeEqual } from "node:crypto";

const QUEUES = [
  "pr_review",
  "semantic_index",
  "qa_answer",
  "intent_plan",
  "preview_build",
  "branch_delete_reconcile",
  "unknown",
] as const;

export type WorkerMetricQueue = (typeof QUEUES)[number];
export type MalformedJobStage = "attempt_counters" | "claim_row" | "payload";

export interface WorkerMetrics {
  malformedPersistedJob(queue: string, stage: MalformedJobStage): void;
  expiredJobLease(queue: string): void;
  renderPrometheus(): string;
}

/** Process-local worker counters with bounded queue and failure-stage labels. */
export function createWorkerMetrics(): WorkerMetrics {
  const malformed = Object.fromEntries(QUEUES.map((queue) => [
    queue,
    { attempt_counters: 0, claim_row: 0, payload: 0 },
  ])) as Record<WorkerMetricQueue, Record<MalformedJobStage, number>>;
  const expiredLeases = Object.fromEntries(QUEUES.map((queue) => [queue, 0])) as Record<WorkerMetricQueue, number>;

  return {
    malformedPersistedJob(queue, stage) {
      malformed[normalizeQueue(queue)][stage]++;
    },
    expiredJobLease(queue) {
      expiredLeases[normalizeQueue(queue)]++;
    },
    renderPrometheus() {
      const lines = [
        "# HELP forge_worker_malformed_persisted_jobs_total Persisted queue jobs rejected by worker validation.",
        "# TYPE forge_worker_malformed_persisted_jobs_total counter",
      ];
      for (const queue of QUEUES) {
        for (const stage of ["attempt_counters", "claim_row", "payload"] as const) {
          lines.push(`forge_worker_malformed_persisted_jobs_total{queue="${queue}",stage="${stage}"} ${malformed[queue][stage]}`);
        }
      }
      lines.push(
        "# HELP forge_worker_expired_job_leases_total Jobs requeued after their worker lease expired.",
        "# TYPE forge_worker_expired_job_leases_total counter",
      );
      for (const queue of QUEUES) {
        lines.push(`forge_worker_expired_job_leases_total{queue="${queue}"} ${expiredLeases[queue]}`);
      }
      lines.push("");
      return lines.join("\n");
    },
  };
}

export const workerMetrics = createWorkerMetrics();

function normalizeQueue(queue: string): WorkerMetricQueue {
  return (QUEUES as readonly string[]).includes(queue) && queue !== "unknown"
    ? queue as WorkerMetricQueue
    : "unknown";
}

export function isLoopbackMetricsAddress(address: string | undefined): boolean {
  return address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
}

export function isMetricsAuthorized(address: string | undefined, presentedToken: string | undefined, configuredToken: string | undefined): boolean {
  if (isLoopbackMetricsAddress(address)) return true;
  if (!configuredToken || !presentedToken) return false;
  const expected = Buffer.from(configuredToken);
  const actual = Buffer.from(presentedToken);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}
