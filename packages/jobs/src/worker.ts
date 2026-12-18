// In-process background worker: claims jobs from the Postgres queue and runs them.
// Runs inside the dev server process (one-command story) and is also the
// standalone worker entry (apps/worker) for production splits.

import { performance } from "node:perf_hooks";
import { and, eq, isNull, or, sql } from "drizzle-orm";
import { db } from "@forge/db";
import { jobQueue, jobRuns, jobEvents, pullRequests, reviewComments, repositories, embeddings, embeddingIndexStaging, embeddingIndexes, branches, previews, organizations, intents } from "@forge/db";
import { repoGitDir } from "@forge/git";
import { analyzeDiffForReview, answerQuestion, generatePlan, embedChunks, embedQuery, embeddingProviderKey, embeddingProviderModel, isAiProviderRateLimit, isAiProviderTimeout, isValidEmbeddedChunks } from "@forge/ai";
import { diffCommits, revParse, catFileText, lsTree } from "@forge/git";
import type { DiffFile, CodeChunk } from "@forge/shared";
import { recoverBranchDeletion } from "./branch-deletion";
import { InvalidQueuedJobError, jobRunType, parseQueuedJob, type QueuedJob } from "./queued-job";
import { createPublicActivitySignal } from "./activity-event";
import { configureWebhookEgress } from "./webhook-config";
import { createConcurrencyGate } from "./provider-gate";
import { workerMetrics, type MalformedJobStage } from "./metrics";
import { finalizePreviewBuild } from "./preview-completion";
import { recoverInterruptedWebhookDeliveries } from "./webhooks";

const WORKER_ID = `worker-${process.pid}`;
const POLL_MS = 500;
const CLAIM_LIMIT = 5;
const DEFAULT_JOB_LEASE_MS = 10 * 60_000;
const requestedTestLeaseMs = process.env.NODE_ENV === "test" ? Number(process.env.FORGE_JOB_LEASE_MS) : NaN;
const JOB_LEASE_MS = Number.isSafeInteger(requestedTestLeaseMs) && requestedTestLeaseMs > 0
  ? requestedTestLeaseMs
  : DEFAULT_JOB_LEASE_MS;
const JOB_HEARTBEAT_MS = Math.max(1_000, Math.min(60_000, Math.floor(JOB_LEASE_MS / 3)));
const EMBEDDING_CHUNK_BATCH_SIZE = 32;
const EMBEDDING_STAGE_BATCH_SIZE = 64;
const EMBEDDING_STAGE_BATCH_BYTES = 4 * 1024 * 1024;
const MAX_INDEX_PROGRESS_EVENTS = 32;
const INDEX_PROGRESS_CHUNK_INTERVAL = 1024;
// Cap in-flight jobs so a burst of pushes cannot fork-bomb the process.
const MAX_CONCURRENT_JOBS = positiveIntegerSetting("FORGE_JOB_CONCURRENCY", 8, 100);
const MAX_CONCURRENT_SEMANTIC_INDEX_JOBS = positiveIntegerSetting("FORGE_SEMANTIC_INDEX_CONCURRENCY", 2, 100);
const MAX_CONCURRENT_AI_PROVIDER_CALLS = positiveIntegerSetting("FORGE_AI_PROVIDER_CONCURRENCY", 4, 100);
const withAiProviderSlot = createConcurrencyGate(MAX_CONCURRENT_AI_PROVIDER_CALLS);
const MAX_SEMANTIC_INDEX_FILES = positiveIntegerSetting("FORGE_SEMANTIC_INDEX_MAX_FILES", 25_000);
const MAX_SEMANTIC_INDEX_CHUNKS = positiveIntegerSetting("FORGE_SEMANTIC_INDEX_MAX_CHUNKS", 50_000);
const MAX_SEMANTIC_INDEX_RUNTIME_MS = positiveIntegerSetting("FORGE_SEMANTIC_INDEX_MAX_RUNTIME_MS", 15 * 60_000);
let inFlight = 0;

let running = false;

export type SsePublishFn = (channel: string, event: string, data: unknown) => void;

let ssePublish: SsePublishFn = () => {};

// Track in-flight job completions so shutdown can drain them.
const inFlightJobs = new Set<Promise<void>>();
const semanticIndexAbortControllers = new Map<number, AbortController>();

export async function startWorker(publish?: SsePublishFn): Promise<void> {
  if (running) return;
  configureWebhookEgress(process.env);
  if (publish) ssePublish = publish;
  try {
    const recovered = await recoverInterruptedWebhookDeliveries();
    if (recovered > 0) console.log(`[worker:${WORKER_ID}] marked ${recovered} interrupted webhook delivery(s) retryable`);
  } catch (err) {
    console.error(`[worker:${WORKER_ID}] webhook recovery failed:`, err);
  }
  running = true;
  console.log(`[worker:${WORKER_ID}] started`);
  void pollLoop();
}

/**
 * Stop claiming, cancel in-flight semantic indexes, and drain jobs (bounded by timeoutMs).
 * Cancelled indexes clean their staging and return to the queue when cancellation
 * completes. Jobs still running after the timeout remain 'active' for lease recovery.
 */
export async function stopWorker(timeoutMs = 30_000): Promise<void> {
  running = false; // poll loop exits; no new claims
  for (const controller of semanticIndexAbortControllers.values()) controller.abort();
  if (inFlightJobs.size === 0) return;
  console.log(`[worker:${WORKER_ID}] draining ${inFlightJobs.size} in-flight job(s)…`);
  const drained = Promise.allSettled([...inFlightJobs]);
  const timeout = new Promise<void>((resolve) => setTimeout(resolve, timeoutMs));
  await Promise.race([drained, timeout]);
  console.log(`[worker:${WORKER_ID}] drain complete (${inFlightJobs.size} remaining, if any)`);
}

async function pollLoop(): Promise<void> {
  let lastJanitor = 0;
  while (running) {
    try {
      const claimed = await claimJobs();
      if (claimed.length === 0) {
        await sleep(POLL_MS);
      }
      // Periodic janitor: every 10 min, purge expired sessions and
      // terminal-state jobs older than a day.
      if (Date.now() - lastJanitor > 10 * 60_000) {
        lastJanitor = Date.now();
        await janitor().catch((err) => {
          console.error("[worker] janitor error:", err);
        });
      }
    } catch (err) {
      console.error("[worker] poll error:", err);
      await sleep(2000);
    }
  }
}

/** Purge expired data: sessions past expiry, done/failed queue rows + runs. */
async function janitor(): Promise<void> {
  await recoverInterruptedWebhookDeliveries();
  await db.execute(sql`DELETE FROM sessions WHERE expires_at < now()`);
  await db.execute(sql`
    DELETE FROM personal_access_tokens
    WHERE revoked_at < now() - interval '30 days'
  `);
  // Partial vectors have no reader once their job is terminal or gone. Keep
  // staged rows only for jobs that can still be resumed or retried.
  await db.execute(sql`
    DELETE FROM embedding_index_staging AS staged
    WHERE NOT EXISTS (
      SELECT 1 FROM job_queue q
      WHERE q.id = staged.job_id
        AND q.queue = 'semantic_index'
        AND q.status IN ('queued', 'active')
    )
  `);
  await db.execute(sql`
    DELETE FROM job_queue
    WHERE status IN ('done','failed')
      AND updated_at < now() - interval '1 day'
  `);
  await db.execute(sql`
    DELETE FROM job_events
    WHERE id IN (
      SELECT je.id FROM job_events je
      JOIN job_runs jr ON jr.id = je.job_run_id
      WHERE jr.finished_at < now() - interval '1 day'
    )
  `);
  await db.execute(sql`
    DELETE FROM job_runs
    WHERE finished_at < now() - interval '1 day'
  `);
  // Delivery payloads (full webhook JSON per row) grow fastest of all.
  await db.execute(sql`
    DELETE FROM webhook_deliveries
    WHERE created_at < now() - interval '30 days'
  `);
  // Activity feed: keep the most recent 1M rows (feeds only read the
  // newest handful, but retention keeps the table (and the per-request
  // unread count) bounded).
  await db.execute(sql`
    DELETE FROM activities
    WHERE id < (SELECT coalesce(max(id), 0) - 1000000 FROM activities)
  `);
  await reapPreviewRuntimes();
  // Preview rows accumulate per build; keep 90 days.
  await db.execute(sql`
    DELETE FROM previews
    WHERE started_at < now() - interval '90 days'
  `);
}

/** Stop Docker preview resources after expiry, PR closure, or row deletion. */
async function reapPreviewRuntimes(): Promise<void> {
  const query = await db.execute(sql`
    SELECT p.id, p.status, p.started_at AS "startedAt", p.expires_at AS "expiresAt", pr.status AS "prStatus"
    FROM previews p
    LEFT JOIN pull_requests pr ON pr.id = p.pr_id
    WHERE p.status IN ('building', 'running')
  `);
  const now = Date.now();
  const activeIds: number[] = [];
  const expired: Array<{ id: number; status: "building" | "running" }> = [];

  for (const value of query.rows as Array<{ id: number; status: "building" | "running"; startedAt: Date | string; expiresAt: Date | string | null; prStatus: string | null }>) {
    const id = Number(value.id);
    const startedAt = new Date(value.startedAt).getTime();
    const expiresAt = value.expiresAt === null ? null : new Date(value.expiresAt).getTime();
    const hasOpenPr = value.prStatus === "open";
    const shouldKeep = value.status === "building"
      ? hasOpenPr && Number.isFinite(startedAt) && now - startedAt < 2 * 60 * 60_000
      : hasOpenPr && expiresAt !== null && Number.isFinite(expiresAt) && expiresAt > now;
    if (shouldKeep) activeIds.push(id);
    else expired.push({ id, status: value.status });
  }

  const { dockerSandboxAvailable, reapDockerPreviews, stopDockerPreview } = await import("@forge/sandbox");
  if (!(await dockerSandboxAvailable())) return;

  for (const preview of expired) {
    await stopDockerPreview(preview.id);
    await db.update(previews).set({
      status: preview.status === "building" ? "failed" : "exited",
      url: null,
      expiresAt: null,
      finishedAt: new Date(),
    }).where(eq(previews.id, preview.id));
  }
  await reapDockerPreviews(activeIds);
}

async function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

interface ClaimedJob {
  id: number;
  queue: string;
  payload: unknown;
  attempts: number;
  maxAttempts: number;
}

function parseClaimedJob(value: unknown): { job: ClaimedJob; invalidFields: [] } | { job: null; invalidFields: string[] } {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return { job: null, invalidFields: ["row"] };
  }
  const row = value as Record<string, unknown>;
  const invalidFields: string[] = [];
  if (typeof row.id !== "number" || !Number.isSafeInteger(row.id) || row.id < 1) invalidFields.push("id");
  if (typeof row.queue !== "string" || row.queue.trim().length === 0 || row.queue.length > 100) invalidFields.push("queue");
  if (typeof row.attempts !== "number" || !Number.isSafeInteger(row.attempts) || row.attempts < 1) invalidFields.push("attempts");
  if (typeof row.maxAttempts !== "number" || !Number.isSafeInteger(row.maxAttempts) || row.maxAttempts < 1) invalidFields.push("maxAttempts");
  if (
    typeof row.attempts === "number"
    && typeof row.maxAttempts === "number"
    && Number.isSafeInteger(row.attempts)
    && Number.isSafeInteger(row.maxAttempts)
    && row.attempts > row.maxAttempts
  ) invalidFields.push("attempts");
  if (invalidFields.length > 0) return { job: null, invalidFields: [...new Set(invalidFields)] };
  return {
    job: {
      id: row.id as number,
      queue: row.queue as string,
      payload: row.payload,
      attempts: row.attempts as number,
      maxAttempts: row.maxAttempts as number,
    },
    invalidFields: [],
  };
}

function positiveIntegerSetting(name: string, fallback: number, maximum = Number.MAX_SAFE_INTEGER): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  if (!/^\d+$/.test(raw)) {
    throw new Error(`${name} must be a positive integer no greater than ${maximum}`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0 || value > maximum) {
    throw new Error(`${name} must be a positive integer no greater than ${maximum}`);
  }
  return value;
}

async function claimJobs(): Promise<ClaimedJob[]> {
  // Requeue expired leases and close the attempt row before claiming work again.
  const expired = await db.execute(sql`
    WITH expired AS (
      UPDATE job_queue SET status = 'queued', locked_at = NULL, locked_by = NULL
      WHERE status = 'active' AND locked_at < now() - (${JOB_LEASE_MS} * interval '1 millisecond')
      RETURNING id, queue
    ), failed_runs AS (
      UPDATE job_runs SET status = 'failed', error = 'worker lease expired before completion', finished_at = now()
      WHERE status = 'running' AND job_queue_id IN (SELECT id FROM expired)
      RETURNING job_queue_id
    )
    SELECT expired.queue FROM expired CROSS JOIN (SELECT count(*) FROM failed_runs) AS completed
  `);
  for (const row of expired.rows ?? []) {
    const queue = asPayloadRecord(row)?.queue;
    workerMetrics.expiredJobLease(typeof queue === "string" ? queue : "unknown");
  }
  // Serialize claims across replicas so the semantic-index concurrency cap is
  // global, while non-index queues can use free slots when that cap is full.
  const budget = Math.min(CLAIM_LIMIT, Math.max(0, MAX_CONCURRENT_JOBS - inFlight));
  if (budget === 0) return [];
  const result = await db.transaction(async (tx) => {
    const malformedJobs: Array<{ queue: string; stage: MalformedJobStage }> = [];
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('forge:job-claim')::bigint)`);
    const malformedCounters = await tx.execute(sql`
      WITH malformed AS (
        SELECT id FROM job_queue
        WHERE status = 'queued' AND (attempts < 0 OR max_attempts < 1 OR attempts >= max_attempts)
        ORDER BY id
        FOR UPDATE SKIP LOCKED
        LIMIT ${budget}
      )
      UPDATE job_queue
      SET status = 'failed', error = 'invalid queued job row: attempt counters', locked_at = NULL, locked_by = NULL, updated_at = now()
      WHERE id IN (SELECT id FROM malformed)
      RETURNING id, queue, attempts, max_attempts AS "maxAttempts"
    `);
    for (const value of malformedCounters.rows ?? []) {
      const row = asPayloadRecord(value);
      if (
        !row
        || typeof row.id !== "number"
        || !Number.isSafeInteger(row.id)
        || typeof row.queue !== "string"
        || typeof row.attempts !== "number"
        || typeof row.maxAttempts !== "number"
      ) throw new Error("invalid queued job counter row did not include diagnostic fields; claim transaction rolled back");
      const invalidFields: string[] = [];
      if (row.attempts < 0 || row.attempts >= row.maxAttempts) invalidFields.push("attempts");
      if (row.maxAttempts < 1) invalidFields.push("maxAttempts");
      const message = `invalid queued job row: ${invalidFields.join(", ")}`;
      await tx.update(jobQueue).set({ error: message }).where(eq(jobQueue.id, row.id));
      await tx.insert(jobRuns).values({
        jobQueueId: row.id,
        type: jobRunType(row.queue),
        repoId: null,
        prId: null,
        status: "failed",
        payload: { invalidClaimFields: invalidFields },
        error: message,
        startedAt: new Date(),
        finishedAt: new Date(),
      });
      malformedJobs.push({ queue: row.queue, stage: "attempt_counters" });
    }
    const claimed: ClaimedJob[] = [];
    for (let slot = 0; slot < budget; slot++) {
      const result = await tx.execute(sql`
        UPDATE job_queue SET status = 'active', locked_at = now(), locked_by = ${WORKER_ID}, attempts = attempts + 1, updated_at = now()
        WHERE id = (
          SELECT candidate.id FROM job_queue AS candidate
          WHERE candidate.status = 'queued' AND candidate.run_at <= now()
            AND candidate.attempts >= 0 AND candidate.attempts < candidate.max_attempts
            AND candidate.max_attempts > 0
            AND (
              candidate.queue <> 'semantic_index'
              OR (
                SELECT count(*) FROM job_queue AS active_index
                WHERE active_index.status = 'active' AND active_index.queue = 'semantic_index'
              ) < ${MAX_CONCURRENT_SEMANTIC_INDEX_JOBS}
            )
          ORDER BY candidate.id
          FOR UPDATE SKIP LOCKED
          LIMIT 1
        )
        RETURNING id, queue, payload, attempts, max_attempts AS "maxAttempts"
      `);
      const value: unknown = result.rows?.[0];
      if (!value) break;
      const parsed = parseClaimedJob(value);
      if (!parsed.job) {
        const row = value as Record<string, unknown>;
        const id = typeof row.id === "number" && Number.isSafeInteger(row.id) ? row.id : null;
        if (id === null) {
          throw new Error("claimed job row did not include a usable id; claim transaction rolled back");
        }
        const invalidFields = parsed.invalidFields;
        const message = `invalid claimed job row: ${invalidFields.join(", ")}`;
        const now = new Date();
        const failed = await tx.update(jobQueue).set({
          status: "failed",
          error: message,
          lockedAt: null,
          lockedBy: null,
          updatedAt: now,
        }).where(and(
          eq(jobQueue.id, id),
          eq(jobQueue.status, "active"),
          eq(jobQueue.lockedBy, WORKER_ID),
        )).returning({ id: jobQueue.id });
        if (failed.length > 0) {
          const queue = typeof row.queue === "string" ? row.queue : "";
          await tx.insert(jobRuns).values({
            jobQueueId: id,
            type: jobRunType(queue),
            repoId: null,
            prId: null,
            status: "failed",
            payload: { invalidClaimFields: invalidFields },
            error: message,
            startedAt: now,
            finishedAt: now,
          });
          malformedJobs.push({ queue, stage: "claim_row" });
        }
        continue;
      }
      claimed.push(parsed.job);
    }
    return { claimed, malformedJobs };
  });
  for (const malformed of result.malformedJobs) {
    workerMetrics.malformedPersistedJob(malformed.queue, malformed.stage);
  }
  for (const job of result.claimed) {
    inFlight++;
    const completion = runJobWithLease(job)
      .catch((err) => {
        console.error(`[worker] job ${job.id} crashed:`, err);
      })
      .finally(() => {
        inFlight--;
        inFlightJobs.delete(completion);
      });
    inFlightJobs.add(completion);
  }
  return result.claimed;
}

async function runJobWithLease(job: ClaimedJob): Promise<void> {
  const heartbeat = setInterval(() => {
    void db.update(jobQueue)
      .set({ lockedAt: new Date() })
      .where(and(
        eq(jobQueue.id, job.id),
        eq(jobQueue.status, "active"),
        eq(jobQueue.lockedBy, WORKER_ID),
      ))
      .catch((err: unknown) => {
        console.error(`[worker] job ${job.id} lease renewal failed:`, err);
      });
  }, JOB_HEARTBEAT_MS);
  heartbeat.unref();
  try {
    await runJob(job);
  } finally {
    clearInterval(heartbeat);
  }
}

async function runJob(job: Job): Promise<void> {
  const { id, queue, payload, attempts, maxAttempts } = job;
  let queuedJob: QueuedJob | null = null;
  let validationError: InvalidQueuedJobError | null = null;
  try {
    queuedJob = parseQueuedJob(queue, payload);
  } catch (error) {
    if (error instanceof InvalidQueuedJobError) validationError = error;
    else throw error;
  }

  const payloadRecord = asPayloadRecord(payload);
  // job_run row for observability. repoId/prId come from the payload so
  // the run can be scoped for SSE authz and per-PR log lookups.
  const repoId = safePositiveId(payloadRecord?.repoId);
  const prId = safePositiveId(payloadRecord?.prId);
  const runPayload = payloadRecord ?? { invalidPayload: payload };
  // The repo/PR may have been deleted between enqueue and run — the FK
  // would crash the job. Insert without them first when they're stale.
  let run: { id: number } | undefined;
  const runStartedAt = new Date();
  try {
    [run] = await db.insert(jobRuns).values({
      jobQueueId: id,
      type: jobRunType(queue),
      repoId,
      prId,
      payload: runPayload,
      status: "running",
      startedAt: runStartedAt,
    }).returning({ id: jobRuns.id });
  } catch {
    [run] = await db.insert(jobRuns).values({
      jobQueueId: id,
      type: jobRunType(queue),
      repoId: null,
      prId: null,
      payload: runPayload,
      status: "running",
      startedAt: runStartedAt,
    }).returning({ id: jobRuns.id });
  }
  if (!run) throw new Error("job run insert failed");
  const runId = run.id;

  const semanticIndexController = queue === "semantic_index" ? new AbortController() : undefined;
  if (semanticIndexController) {
    semanticIndexAbortControllers.set(id, semanticIndexController);
    if (!running) semanticIndexController.abort();
  }
  const startedAt = Date.now();
  try {
    if (validationError) {
      workerMetrics.malformedPersistedJob(queue, "payload");
      throw validationError;
    }
    if (!queuedJob) throw new InvalidQueuedJobError("queue payload validation did not produce a job");
    const result = await dispatch(queuedJob, runId, id, semanticIndexController?.signal);
    if (result?.deferred === true) {
      await db.transaction(async (tx) => {
        const deferred = await tx.update(jobQueue).set({
          status: "queued",
          result: { deferred: true },
          error: null,
          attempts: sql`greatest(${jobQueue.attempts} - 1, 0)`,
          runAt: new Date(Date.now() + 30_000),
          lockedAt: null,
          lockedBy: null,
          updatedAt: new Date(),
        }).where(and(
          eq(jobQueue.id, id),
          eq(jobQueue.status, "active"),
          eq(jobQueue.lockedBy, WORKER_ID),
        )).returning({ id: jobQueue.id });
        if (deferred.length === 0) throw new Error("job lease expired before deferral");
        await tx.update(jobRuns).set({ status: "done", result: { deferred: true }, finishedAt: new Date() }).where(eq(jobRuns.id, runId));
      });
      return;
    }
    await db.transaction(async (tx) => {
      const completed = await tx.update(jobQueue).set({
        status: "done",
        result: { ok: true },
        lockedAt: null,
        lockedBy: null,
        updatedAt: new Date(),
      }).where(and(
        eq(jobQueue.id, id),
        eq(jobQueue.status, "active"),
        eq(jobQueue.lockedBy, WORKER_ID),
      )).returning({ id: jobQueue.id });
      if (completed.length === 0) throw new Error("job lease expired before completion");
      await tx.update(jobRuns).set({ status: "done", result: result ?? { ok: true }, finishedAt: new Date() }).where(eq(jobRuns.id, runId));
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[worker] job ${id} (${queue}) failed:`, message);
    const willRetry = !(err instanceof InvalidQueuedJobError)
      && !(err instanceof InvalidEmbeddingIndexError)
      && !(err instanceof SemanticIndexBudgetExceededError)
      && attempts < maxAttempts;
    await db.transaction(async (tx) => {
      await tx.update(jobQueue).set({
        status: willRetry ? "queued" : "failed",
        error: message,
        runAt: new Date(Date.now() + backoffMs(attempts)),
        lockedAt: null,
        lockedBy: null,
        updatedAt: new Date(),
      }).where(and(
        eq(jobQueue.id, id),
        eq(jobQueue.status, "active"),
        eq(jobQueue.lockedBy, WORKER_ID),
      ));
      await tx.update(jobRuns).set({ status: "failed", error: message, finishedAt: new Date() }).where(eq(jobRuns.id, runId));
    });
  } finally {
    if (semanticIndexController) semanticIndexAbortControllers.delete(id);
  }
}

function backoffMs(attempts: number): number {
  return Math.min(60_000, 1000 * 2 ** attempts);
}

type Job = ClaimedJob;

interface JobResult { [k: string]: unknown }

async function dispatch(job: QueuedJob, runId: number, jobId: number, signal?: AbortSignal): Promise<JobResult | null> {
  switch (job.queue) {
    case "pr_review":
      return runPrReview(job.payload, runId);
    case "semantic_index":
      return runSemanticIndex(job.payload, runId, jobId, signal);
    case "qa_answer":
      return runQaAnswer(job.payload, runId);
    case "intent_plan":
      return runIntentPlan(job.payload, runId);
    case "preview_build":
      return runPreviewBuild(job.payload, runId);
    case "branch_delete_reconcile":
      return recoverBranchDeletion(job.payload);
  }
}

function asPayloadRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function safePositiveId(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

class InvalidEmbeddingIndexError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidEmbeddingIndexError";
  }
}

class SemanticIndexBudgetExceededError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SemanticIndexBudgetExceededError";
  }
}

/**
 * Log a job event. `prRef` identifies the PR for SSE fanout: the browser
 * subscribes with the repo-scoped channel `<org>/<repo>/pr-<number>`
 * (matching authorizeSse), never the DB id.
 */
async function logEvent(
  runId: number,
  level: "info" | "warn" | "error",
  message: string,
  prRef?: { id: number; number: number; org: string; repo: string },
): Promise<void> {
  const [event] = await db.insert(jobEvents)
    .values({ jobRunId: runId, level, message })
    .returning({ id: jobEvents.id });
  if (!event) throw new Error("job event insert did not return an id");
  const payload = { id: event.id, level, message };
  ssePublish(`job-${runId}`, "log", payload);
  if (prRef) ssePublish(`${prRef.org}/${prRef.repo}/pr-${prRef.number}`, "log", payload);
  const activitySignal = createPublicActivitySignal();
  ssePublish(`pr-activity`, activitySignal.event, activitySignal.data);
}

// ---------- job implementations ----------

// Serialize AI-review writes per PR: overlapping runs must not interleave
// delete/insert of ai_review comments (duplicated or halved comment sets).
const reviewLocks = new Map<number, Promise<unknown>>();

async function runPrReview(payload: { repoId: number; prId: number }, runId: number): Promise<JobResult> {
  const prev = reviewLocks.get(payload.prId) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(() => runPrReviewInner(payload, runId));
  reviewLocks.set(payload.prId, next);
  try {
    return await next;
  } finally {
    if (reviewLocks.get(payload.prId) === next) reviewLocks.delete(payload.prId);
  }
}

async function runPrReviewInner(payload: { repoId: number; prId: number }, runId: number): Promise<JobResult> {
  const prRows = await db.select().from(pullRequests).where(eq(pullRequests.id, payload.prId)).limit(1);
  const pr = prRows[0];
  if (!pr) throw new Error(`pr ${payload.prId} not found`);
  const repoRows = await db
    .select({ name: repositories.name, slug: organizations.slug, defaultBranch: repositories.defaultBranch })
    .from(repositories)
    .innerJoin(organizations, eq(organizations.id, repositories.orgId))
    .where(eq(repositories.id, pr.repoId))
    .limit(1);
  const repo = repoRows[0];
  if (!repo) throw new Error(`repo ${pr.repoId} not found`);
  const gitDir = repoGitDir(repo.slug, repo.name);

  await logEvent(runId, "info", `Reviewing PR #${pr.number}: ${pr.title}`, { id: pr.id, number: pr.number, org: repo.slug, repo: repo.name });
  const baseSha = pr.baseSha ?? (await revParse(gitDir, pr.baseBranch));
  const headSha = pr.headSha;
  if (!headSha) throw new Error("cannot resolve head sha");
  // First-branch-of-empty-repo: the base branch may not exist yet (the PR
  // was opened by the branch's very first push). Diff the whole branch as
  // new code — diffRevs' two-dot form accepts the empty-tree SHA as base.
  const diff: DiffFile[] = baseSha
    ? await diffCommits(gitDir, baseSha, headSha)
    : await (await import("@forge/git")).diffFromEmpty(gitDir, headSha);

  const analysis = await withAiProviderSlot(() => analyzeDiffForReview(diff));
  await logEvent(runId, "info", `Analysis complete: ${analysis.findings.length} findings, risk ${analysis.riskScore}/100 (${analysis.mode} mode)`, { id: pr.id, number: pr.number, org: repo.slug, repo: repo.name });

  // Remove previous AI review comments, post fresh ones (inside the per-PR lock).
  await db.delete(reviewComments).where(and(eq(reviewComments.prId, pr.id), eq(reviewComments.kind, "ai_review")));
  for (const f of analysis.findings) {
    await db.insert(reviewComments).values({
      prId: pr.id,
      commitSha: headSha,
      path: f.path,
      line: f.line,
      side: f.side,
      body: `**[${f.severity.toUpperCase()}] ${f.title}**\n\n${f.detail}${f.suggestion ? `\n\n_Suggestion:_ ${f.suggestion}` : ""}`,
      kind: "ai_review",
      severity: f.severity,
    });
  }
  await db.update(pullRequests).set({
    riskScore: analysis.riskScore,
    riskSummary: analysis.summary,
    reviewMode: analysis.mode,
    updatedAt: new Date(),
  }).where(eq(pullRequests.id, pr.id));

  return { findings: analysis.findings.length, riskScore: analysis.riskScore, mode: analysis.mode };
}

async function runSemanticIndex(payload: { repoId: number; branch: string; commitSha: string }, runId: number, jobId: number, signal?: AbortSignal): Promise<JobResult> {
  const repoRows = await db
    .select({ name: repositories.name, slug: organizations.slug })
    .from(repositories)
    .innerJoin(organizations, eq(organizations.id, repositories.orgId))
    .where(eq(repositories.id, payload.repoId))
    .limit(1);
  const repo = repoRows[0];
  if (!repo) throw new Error(`repo ${payload.repoId} not found`);
  const gitDir = repoGitDir(repo.slug, repo.name);
  const providerKey = embeddingProviderKey();
  const model = embeddingProviderModel();

  // A queued push can be overtaken by a later push before the worker claims
  // it. Do not replace a newer index with vectors for an old ref.
  if (await revParse(gitDir, payload.branch) !== payload.commitSha) {
    await logEvent(runId, "info", `Skipped superseded index job for ${repo.slug}/${repo.name}@${payload.branch}`);
    return { chunks: 0, superseded: true };
  }

  const existing = (await db.select({ commitSha: embeddingIndexes.commitSha, providerKey: embeddingIndexes.providerKey, status: embeddingIndexes.status, jobId: embeddingIndexes.jobId })
    .from(embeddingIndexes)
    .where(and(eq(embeddingIndexes.repoId, payload.repoId), eq(embeddingIndexes.branch, payload.branch)))
    .limit(1))[0];
  if (existing?.jobId !== null && existing?.jobId !== undefined && existing.jobId !== jobId) {
    await logEvent(runId, "info", `Skipped outdated index job for ${repo.slug}/${repo.name}@${payload.branch}`);
    return { chunks: 0, superseded: true };
  }
  if (existing?.status === "ready" && existing.commitSha === payload.commitSha && existing.providerKey === providerKey) {
    return { chunks: 0, skipped: true };
  }
  if (existing?.jobId === jobId && existing.providerKey !== providerKey) return { deferred: true };

  const [ownership] = await db.insert(embeddingIndexes).values({
    repoId: payload.repoId,
    branch: payload.branch,
    commitSha: payload.commitSha,
    providerKey,
    model,
    status: "indexing",
    error: null,
    dimension: null,
    jobId,
    updatedAt: new Date(),
  }).onConflictDoUpdate({
    target: [embeddingIndexes.repoId, embeddingIndexes.branch],
    set: {
      commitSha: payload.commitSha,
      providerKey,
      model,
      status: "indexing",
      error: null,
      dimension: null,
      jobId,
      updatedAt: new Date(),
    },
    setWhere: or(isNull(embeddingIndexes.jobId), eq(embeddingIndexes.jobId, jobId)),
  }).returning({ jobId: embeddingIndexes.jobId });
  if (!ownership || ownership.jobId !== jobId) {
    await logEvent(runId, "info", `Skipped outdated index job for ${repo.slug}/${repo.name}@${payload.branch}`);
    return { chunks: 0, superseded: true };
  }

  await logEvent(runId, "info", `Indexing ${repo.slug}/${repo.name}@${payload.branch} @ ${payload.commitSha.slice(0, 7)}`);

  try {
    // A worker retry rebuilds staging from scratch. The branch lock also
    // prevents a superseded worker from inserting rows after this cleanup.
    await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${payload.repoId}, hashtext(${"branch:" + payload.branch}))`);
      const owner = (await tx.select({ jobId: embeddingIndexes.jobId }).from(embeddingIndexes)
        .where(and(eq(embeddingIndexes.repoId, payload.repoId), eq(embeddingIndexes.branch, payload.branch)))
        .for("update").limit(1))[0];
      if (owner?.jobId !== jobId) throw new SupersededIndexBuild();
      await tx.delete(embeddingIndexStaging).where(and(
        eq(embeddingIndexStaging.repoId, payload.repoId),
        eq(embeddingIndexStaging.branch, payload.branch),
      ));
    });
    const values: Array<typeof embeddingIndexStaging.$inferInsert> = [];
    let bufferedBytes = 0;
    let fileCount = 0;
    let chunkCount = 0;
    let stagedChunkCount = 0;
    let progressEventCount = 0;
    let lastProgressChunkCount = 0;
    let dimension: number | null = null;
    const indexingStartedAt = performance.now();
    const assertRuntimeBudget = () => {
      signal?.throwIfAborted();
      if (performance.now() - indexingStartedAt >= MAX_SEMANTIC_INDEX_RUNTIME_MS) {
        throw new SemanticIndexBudgetExceededError(
          `Semantic index runtime budget exceeded (${MAX_SEMANTIC_INDEX_RUNTIME_MS} ms). Raise FORGE_SEMANTIC_INDEX_MAX_RUNTIME_MS or split the repository before retrying.`,
        );
      }
    };
    const assertChunkBudget = (additionalChunks: number) => {
      if (chunkCount + additionalChunks > MAX_SEMANTIC_INDEX_CHUNKS) {
        throw new SemanticIndexBudgetExceededError(
          `Semantic index chunk budget exceeded: more than ${MAX_SEMANTIC_INDEX_CHUNKS} chunks are required. Raise FORGE_SEMANTIC_INDEX_MAX_CHUNKS or split the repository before retrying.`,
        );
      }
    };
    const flushStaged = async () => {
      if (values.length === 0) return;
      assertRuntimeBudget();
      const batchChunkCount = values.length;
      await db.transaction(async (tx) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(${payload.repoId}, hashtext(${"branch:" + payload.branch}))`);
        assertRuntimeBudget();
        const owner = (await tx.select({ jobId: embeddingIndexes.jobId }).from(embeddingIndexes)
          .where(and(eq(embeddingIndexes.repoId, payload.repoId), eq(embeddingIndexes.branch, payload.branch)))
          .for("update").limit(1))[0];
        if (owner?.jobId !== jobId) throw new SupersededIndexBuild();
        await tx.insert(embeddingIndexStaging).values(values);
      });
      stagedChunkCount += batchChunkCount;
      values.length = 0;
      bufferedBytes = 0;
      if (
        progressEventCount < MAX_INDEX_PROGRESS_EVENTS &&
        (progressEventCount === 0 || stagedChunkCount - lastProgressChunkCount >= INDEX_PROGRESS_CHUNK_INTERVAL)
      ) {
        progressEventCount++;
        lastProgressChunkCount = stagedChunkCount;
        await logEvent(runId, "info", `Semantic index progress: ${stagedChunkCount} chunks staged; ${fileCount} files scanned`).catch((error: unknown) => {
          console.error(`[worker] failed to publish semantic-index progress for job ${jobId}:`, error);
        });
      }
    };

    for await (const filePath of listTreeFiles(gitDir, payload.commitSha)) {
      assertRuntimeBudget();
      fileCount++;
      if (fileCount > MAX_SEMANTIC_INDEX_FILES) {
        throw new SemanticIndexBudgetExceededError(
          `Semantic index file budget exceeded: more than ${MAX_SEMANTIC_INDEX_FILES} files were found. Raise FORGE_SEMANTIC_INDEX_MAX_FILES or split the repository before retrying.`,
        );
      }
      if (!shouldIndex(filePath)) continue;
      const blobSha = await revParse(gitDir, `${payload.commitSha}:${filePath}`);
      if (!blobSha) continue;
      const content = await catFileText(gitDir, blobSha, 512 * 1024);
      if (!content) continue;
      const chunks = chunkFile(filePath, content);
      if (chunks.length === 0) continue;
      for (let offset = 0; offset < chunks.length; offset += EMBEDDING_CHUNK_BATCH_SIZE) {
        assertRuntimeBudget();
        const batch = chunks.slice(offset, offset + EMBEDDING_CHUNK_BATCH_SIZE);
        assertChunkBudget(batch.length);
        const embedded = await withAiProviderSlot(() => embedChunks(batch, { signal }), { signal });
        assertRuntimeBudget();
        assertChunkBudget(embedded.length);
        for (const chunk of embedded) {
          if (chunk.embedding.length === 0) throw new Error("embedding provider returned an empty vector");
          if (dimension === null) dimension = chunk.embedding.length;
          if (chunk.embedding.length !== dimension) throw new Error("embedding dimension changed during index build");

          const stagedChunk = {
            jobId,
            repoId: payload.repoId,
            branch: payload.branch,
            path: chunk.path,
            lineStart: chunk.lineStart,
            lineEnd: chunk.lineEnd,
            symbol: chunk.symbol,
            kind: chunk.kind,
            content: chunk.content,
            embedding: chunk.embedding as never,
          };
          const chunkBytes = Buffer.byteLength(chunk.content, "utf8") + chunk.embedding.length * 8 + 128;
          if (values.length > 0 && (values.length >= EMBEDDING_STAGE_BATCH_SIZE || bufferedBytes + chunkBytes > EMBEDDING_STAGE_BATCH_BYTES)) {
            await flushStaged();
          }
          values.push(stagedChunk);
          bufferedBytes += chunkBytes;
          chunkCount++;
          if (values.length >= EMBEDDING_STAGE_BATCH_SIZE || bufferedBytes >= EMBEDDING_STAGE_BATCH_BYTES) {
            await flushStaged();
          }
        }
      }
    }
    await flushStaged();

    assertRuntimeBudget();
    const result = await db.transaction(async (tx) => {
      // Keep provider calls outside this transaction; lock only the final
      // ownership check and atomic replacement of the branch vectors.
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${payload.repoId}, hashtext(${"branch:" + payload.branch}))`);
      assertRuntimeBudget();
      if (await revParse(gitDir, payload.branch) !== payload.commitSha) throw new SupersededIndexBuild();
      assertRuntimeBudget();
      const owner = (await tx.select({ jobId: embeddingIndexes.jobId }).from(embeddingIndexes)
        .where(and(eq(embeddingIndexes.repoId, payload.repoId), eq(embeddingIndexes.branch, payload.branch)))
        .for("update").limit(1))[0];
      if (owner?.jobId !== jobId) throw new SupersededIndexBuild();

      assertRuntimeBudget();
      await tx.delete(embeddings).where(and(eq(embeddings.repoId, payload.repoId), eq(embeddings.branch, payload.branch)));
      await tx.execute(sql`
        INSERT INTO embeddings (repo_id, branch, path, line_start, line_end, symbol, kind, content, embedding)
        SELECT repo_id, branch, path, line_start, line_end, symbol, kind, content, embedding
        FROM embedding_index_staging
        WHERE repo_id = ${payload.repoId} AND branch = ${payload.branch} AND job_id = ${jobId}
      `);
      await tx.delete(embeddingIndexStaging).where(and(
        eq(embeddingIndexStaging.repoId, payload.repoId),
        eq(embeddingIndexStaging.branch, payload.branch),
        eq(embeddingIndexStaging.jobId, jobId),
      ));
      if (await revParse(gitDir, payload.branch) !== payload.commitSha) throw new SupersededIndexBuild();
      assertRuntimeBudget();
      await tx.insert(embeddingIndexes).values({
        repoId: payload.repoId,
        branch: payload.branch,
        commitSha: payload.commitSha,
        providerKey,
        model,
        dimension,
        status: "ready",
        error: null,
        jobId,
        updatedAt: new Date(),
      }).onConflictDoUpdate({
        target: [embeddingIndexes.repoId, embeddingIndexes.branch],
        set: { commitSha: payload.commitSha, providerKey, model, dimension, status: "ready", error: null, jobId, updatedAt: new Date() },
      });
      return { files: fileCount, chunks: chunkCount };
    });
    await logEvent(runId, "info", `Found ${result.files} files to index`);
    await logEvent(runId, "info", `Indexed ${result.chunks} chunks`);
    return result;
  } catch (error) {
    await db.delete(embeddingIndexStaging).where(and(
      eq(embeddingIndexStaging.repoId, payload.repoId),
      eq(embeddingIndexStaging.branch, payload.branch),
      eq(embeddingIndexStaging.jobId, jobId),
    )).catch((cleanupError: unknown) => {
      console.error(`[worker] failed to clean staged vectors for job ${jobId}:`, cleanupError);
    });
    if (error instanceof SupersededIndexBuild) {
      await db.update(embeddingIndexes).set({ status: "stale", error: null, updatedAt: new Date() })
        .where(and(
          eq(embeddingIndexes.repoId, payload.repoId),
          eq(embeddingIndexes.branch, payload.branch),
          eq(embeddingIndexes.commitSha, payload.commitSha),
          eq(embeddingIndexes.providerKey, providerKey),
          eq(embeddingIndexes.jobId, jobId),
        ));
      return { chunks: 0, superseded: true };
    }
    // Do not persist provider responses or configuration values here. The
    // detailed failure remains in worker logs/job history.
    await db.update(embeddingIndexes).set({
      status: "failed",
      error: error instanceof SemanticIndexBudgetExceededError
        ? error.message
        : "Index build failed. Check worker logs and embedding provider settings.",
      updatedAt: new Date(),
    }).where(and(
      eq(embeddingIndexes.repoId, payload.repoId),
      eq(embeddingIndexes.branch, payload.branch),
      eq(embeddingIndexes.commitSha, payload.commitSha),
      eq(embeddingIndexes.providerKey, providerKey),
      eq(embeddingIndexes.jobId, jobId),
    ));
    throw error;
  }
}

class SupersededIndexBuild extends Error {}

async function* listTreeFiles(gitDir: string, sha: string): AsyncGenerator<string> {
  async function* walk(treePath: string): AsyncGenerator<string> {
    const entries = await lsTree(gitDir, sha, treePath);
    for (const e of entries) {
      // lsTree returns paths relative to treePath; re-join for the full path.
      const fullPath = treePath ? `${treePath}/${e.path}` : e.path;
      if (e.type === "tree") {
        yield* walk(fullPath);
      } else if (e.type === "blob") {
        yield fullPath;
      }
    }
  }
  yield* walk("");
}

const TEXT_EXTENSIONS = new Set([
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".json", ".md", ".txt", ".css", ".scss", ".html",
  ".py", ".rs", ".go", ".rb", ".java", ".kt", ".c", ".h", ".cpp", ".hpp", ".sh", ".yml", ".yaml", ".toml",
]);

function shouldIndex(path: string): boolean {
  const dot = path.lastIndexOf(".");
  if (dot === -1) return false;
  const ext = path.slice(dot).toLowerCase();
  return TEXT_EXTENSIONS.has(ext) && !path.includes("node_modules/") && !path.startsWith("data/");
}

function chunkFile(path: string, content: string): CodeChunk[] {
  // Simple chunker: for code, split on function/class boundaries (heuristic);
  // for prose (markdown), split on headings.
  const lines = content.split("\n");
  const chunks: CodeChunk[] = [];
  if (path.endsWith(".md")) {
    return chunkMarkdown(path, lines);
  }
  // Code chunking: accumulate ~40-line windows aligned to top-level declarations
  const WINDOW = 40;
  let start = 0;
  while (start < lines.length) {
    const slice = lines.slice(start, start + WINDOW);
    const firstDecl = slice.find((l) => /^(export\s+)?(async\s+)?(function|class|interface|type|const|enum)\b/.test(l.trim()));
    const symbol = firstDecl ? (/(?:function|class|interface|type|enum)\s+([A-Za-z0-9_$]+)/.exec(firstDecl)?.[1] ?? null) : null;
    chunks.push({
      path,
      branch: "",
      lineStart: start + 1,
      lineEnd: start + slice.length,
      symbol,
      kind: "symbol",
      content: slice.join("\n"),
    });
    start += WINDOW;
  }
  return chunks;
}

function chunkMarkdown(path: string, lines: string[]): CodeChunk[] {
  const chunks: CodeChunk[] = [];
  let start = 0;
  let heading: string | null = null;
  const push = (from: number, to: number) => {
    if (to <= from) return;
    chunks.push({
      path,
      branch: "",
      lineStart: from + 1,
      lineEnd: to,
      symbol: heading,
      kind: "text",
      content: lines.slice(from, to).join("\n"),
    });
  };
  for (let i = 0; i < lines.length; i++) {
    const h = /^#{1,3}\s+(.*)$/.exec(lines[i]!);
    if (h) {
      push(start, i);
      start = i;
      heading = h[1] ?? null;
    }
  }
  push(start, lines.length);
  return chunks;
}

async function runQaAnswer(payload: { repoId: number; branch: string; question: string; askerId: number | null }, runId: number): Promise<JobResult> {
  const { profile, chunks } = await loadReadyEmbeddings(payload.repoId, payload.branch);
  const queryVector = chunks.length > 0 ? await withAiProviderSlot(() => embedQuery(payload.question)) : undefined;
  if (queryVector && queryVector.length !== profile.dimension) {
    throw new Error("semantic index dimension does not match the active query provider; rebuild the index");
  }
  const answer = await withAiProviderSlot(() => answerQuestion(payload.question, chunks, queryVector));
  return { answer: answer.answer, citations: answer.citations.length, mode: answer.mode };
}

async function runIntentPlan(payload: { repoId: number; intentId: number }, runId: number): Promise<JobResult> {
  const intentRows = await db.select().from(intents).where(eq(intents.id, payload.intentId)).limit(1);
  const intent = intentRows[0];
  if (!intent) throw new Error(`intent ${payload.intentId} not found`);
  await logEvent(runId, "info", `Drafting implementation plan for #${intent.number}: ${intent.title}`);
  const planBranch = (await db.select({ defaultBranch: repositories.defaultBranch })
      .from(repositories).where(eq(repositories.id, payload.repoId)).limit(1))[0]?.defaultBranch ?? "main";
  try {
    const { profile, chunks: allChunks } = await loadReadyEmbeddings(payload.repoId, planBranch);
    const chunks = allChunks.slice(0, 60);
    const query = `${intent.title}\n${intent.description ?? ""}`;
    const queryVector = chunks.length > 0 ? await withAiProviderSlot(() => embedQuery(query)) : undefined;
    if (queryVector && queryVector.length !== profile.dimension) {
      throw new Error("semantic index dimension does not match the active query provider; rebuild the index");
    }
    const plan = await withAiProviderSlot(() => generatePlan({ title: intent.title, description: intent.description ?? "" }, chunks, queryVector));
    await db.update(intents).set({ plan, planState: "ready", planError: null }).where(eq(intents.id, payload.intentId));
    return { steps: plan.steps.length };
  } catch (error) {
    const planError = isAiProviderTimeout(error)
      ? "The AI provider timed out while drafting this plan. Please retry."
      : isAiProviderRateLimit(error)
        ? "The AI provider is rate-limiting plan requests. Please retry shortly."
        : "Plan generation failed. Retry; if it continues, check the semantic index and AI provider settings.";
    await db.update(intents).set({ planState: "failed", planError }).where(eq(intents.id, payload.intentId));
    throw error;
  }
}

async function loadReadyEmbeddings(repoId: number, branch: string) {
  const profile = (await db.select().from(embeddingIndexes)
    .where(and(eq(embeddingIndexes.repoId, repoId), eq(embeddingIndexes.branch, branch))).limit(1))[0];
  if (!profile || profile.status !== "ready" || profile.providerKey !== embeddingProviderKey()) {
    throw new Error(`semantic index for ${branch} is missing, stale, or not ready; rebuild the index`);
  }
  const branchRow = (await db.select({ commitSha: branches.commitSha }).from(branches)
    .where(and(eq(branches.repoId, repoId), eq(branches.name, branch))).limit(1))[0];
  if (!branchRow || branchRow.commitSha !== profile.commitSha) {
    throw new Error(`semantic index for ${branch} is behind the branch head; rebuild the index`);
  }
  const chunks = await db.select().from(embeddings)
    .where(and(eq(embeddings.repoId, repoId), eq(embeddings.branch, branch)));
  if (!isValidEmbeddedChunks(chunks, profile.dimension)) {
    const message = `semantic index for ${branch} contains malformed embedding data; rebuild the index`;
    const markedStale = await db.update(embeddingIndexes).set({
      status: "stale",
      error: message,
      updatedAt: new Date(),
    }).where(and(
      eq(embeddingIndexes.repoId, repoId),
      eq(embeddingIndexes.branch, branch),
      eq(embeddingIndexes.commitSha, profile.commitSha),
      eq(embeddingIndexes.providerKey, profile.providerKey),
      eq(embeddingIndexes.status, "ready"),
      profile.jobId === null ? isNull(embeddingIndexes.jobId) : eq(embeddingIndexes.jobId, profile.jobId),
    )).returning({ repoId: embeddingIndexes.repoId });
    if (markedStale.length === 0) {
      throw new Error(`semantic index for ${branch} changed during validation; retry this request`);
    }
    throw new InvalidEmbeddingIndexError(message);
  }
  return { profile, chunks };
}

async function runPreviewBuild(payload: { repoId: number; prId: number; commitSha: string; branch: string }, runId: number): Promise<JobResult> {
  const repoRows = await db
    .select({ name: repositories.name, slug: organizations.slug })
    .from(repositories)
    .innerJoin(organizations, eq(organizations.id, repositories.orgId))
    .where(eq(repositories.id, payload.repoId))
    .limit(1);
  const repo = repoRows[0];
  if (!repo) throw new Error(`repo ${payload.repoId} not found`);
  const prRows = await db
    .select({ id: pullRequests.id, number: pullRequests.number, status: pullRequests.status, headSha: pullRequests.headSha })
    .from(pullRequests)
    .where(eq(pullRequests.id, payload.prId))
    .limit(1);
  const prBase = prRows[0];
  if (!prBase) throw new Error(`pr ${payload.prId} not found`);
  const prRef = { id: prBase.id, number: prBase.number, org: repo.slug, repo: repo.name };
  if (prBase.status !== "open" || prBase.headSha !== payload.commitSha) {
    const reason = prBase.status !== "open" ? `pull_request_${prBase.status}` : "pull_request_head_superseded";
    await logEvent(runId, "info", prBase.status !== "open"
      ? `Skipped preview build for ${prBase.status} pull request #${prBase.number}.`
      : `Skipped preview build for pull request #${prBase.number}; commit ${payload.commitSha.slice(0, 7)} is no longer the head.`, prRef);
    return { skipped: true, reason };
  }

  const gitDir = repoGitDir(repo.slug, repo.name);
  const { runSandboxBuild, runSandboxPreview } = await import("@forge/sandbox");
  const [preview] = await db.insert(previews).values({
    repoId: payload.repoId,
    prId: payload.prId,
    branch: payload.branch,
    commitSha: payload.commitSha,
    status: "building",
  }).returning({ id: previews.id });
  if (!preview) throw new Error("preview insert failed");

  const packageBlob = await revParse(gitDir, `${payload.commitSha}:package.json`).catch(() => null);
  const packageRaw = packageBlob ? await catFileText(gitDir, packageBlob, 256 * 1024).catch(() => null) : null;
  let hasStartScript = false;
  try {
    const manifest = JSON.parse(packageRaw ?? "null") as { scripts?: Record<string, unknown> } | null;
    hasStartScript = typeof manifest?.scripts?.start === "string" && Boolean(manifest.scripts.start.trim());
  } catch {
    // The build adapter will report an invalid manifest with its normal guidance.
  }

  let logWrites = Promise.resolve();
  const buildSpec = {
    gitDir,
    commitSha: payload.commitSha,
    previewId: preview.id,
    onLog: (line: string) => {
      logWrites = logWrites.then(() => logEvent(runId, "info", line, prRef)).catch(() => {});
    },
  };
  type BuildResult = Awaited<ReturnType<typeof runSandboxBuild>>;
  type PreviewResult = Awaited<ReturnType<typeof runSandboxPreview>>;
  let result: BuildResult | PreviewResult;
  try {
    result = hasStartScript
      ? await runSandboxPreview(buildSpec)
      : await runSandboxBuild(buildSpec);
  } catch (err) {
    await logWrites;
    const current = await finalizePreviewBuild({ previewId: preview.id, prId: prBase.id, commitSha: payload.commitSha, status: "failed" });
    if (!current) {
      const { stopDockerPreview } = await import("@forge/sandbox");
      await stopDockerPreview(preview.id);
      await logEvent(runId, "info", `Discarded superseded preview build for pull request #${prBase.number}.`, prRef);
      ssePublish(`${prRef.org}/${prRef.repo}/pr-${prRef.number}`, "preview", { previewId: preview.id, status: "exited" });
      return { skipped: true, reason: "pull_request_head_superseded" };
    }
    throw err;
  }
  await logWrites;
  const liveUrl = "url" in result ? result.url ?? null : null;
  const expiresAt = "expiresAt" in result ? result.expiresAt ?? null : null;
  const status = result.ok ? (liveUrl ? "running" : "succeeded") : "failed";
  const current = await finalizePreviewBuild({
    previewId: preview.id,
    prId: prBase.id,
    commitSha: payload.commitSha,
    status,
    exitCode: result.exitCode ?? null,
    durationMs: result.durationMs,
    adapter: result.adapter,
    url: liveUrl,
    expiresAt,
  });
  if (!current) {
    const { stopDockerPreview } = await import("@forge/sandbox");
    await stopDockerPreview(preview.id);
    await logEvent(runId, "info", `Discarded superseded preview build for pull request #${prBase.number}.`, prRef);
  }
  const finalStatus = current ? status : "exited";
  ssePublish(`${prRef.org}/${prRef.repo}/pr-${prRef.number}`, "preview", { previewId: preview.id, status: finalStatus });
  return current
    ? { ok: result.ok, exitCode: result.exitCode, adapter: result.adapter, status, live: Boolean(liveUrl) }
    : { skipped: true, reason: "pull_request_head_superseded" };
}
