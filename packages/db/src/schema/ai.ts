// AI + jobs tables: embeddings, staging, queue, runs, events, previews, activity.

import {
  customType,
  pgTable,
  serial,
  text,
  timestamp,
  integer,
  real,
  date,
  jsonb,
  index,
  primaryKey,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import type { JobRunType, JobStatus, PreviewStatus } from "@forge/shared";
import { repositories } from "./repos";
import { pullRequests } from "./collab";
import { users } from "./auth";

const cube = customType<{ data: number[]; driverData: string }>({
  dataType: () => "cube",
  toDriver: (value) => `(${value.join(",")})`,
  fromDriver: (value) => value.slice(1, -1).split(",").map(Number),
});

export const embeddings = pgTable(
  "embeddings",
  {
    id: serial("id").primaryKey(),
    repoId: integer("repo_id")
      .notNull()
      .references(() => repositories.id, { onDelete: "cascade" }),
    branch: text("branch").notNull(),
    path: text("path").notNull(),
    lineStart: integer("line_start").notNull(),
    lineEnd: integer("line_end").notNull(),
    symbol: text("symbol"),
    kind: text("kind").$type<"symbol" | "text">().notNull(),
    content: text("content").notNull(),
    embedding: real("embedding").array().notNull(),
    searchEmbedding: cube("search_embedding").generatedAlwaysAs(sql`forge_embedding_projection(embedding)`),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("emb_repo_branch_idx").on(t.repoId, t.branch),
    index("emb_path_idx").on(t.repoId, t.path),
    index("emb_search_cube_idx").using("gist", t.searchEmbedding),
  ],
);

/** Temporary, job-scoped vectors for bounded semantic-index builds. */
export const embeddingIndexStaging = pgTable(
  "embedding_index_staging",
  {
    jobId: integer("job_id").notNull(),
    repoId: integer("repo_id")
      .notNull()
      .references(() => repositories.id, { onDelete: "cascade" }),
    branch: text("branch").notNull(),
    path: text("path").notNull(),
    lineStart: integer("line_start").notNull(),
    lineEnd: integer("line_end").notNull(),
    symbol: text("symbol"),
    kind: text("kind").$type<"symbol" | "text">().notNull(),
    content: text("content").notNull(),
    embedding: real("embedding").array().notNull(),
  },
  (t) => [index("embedding_index_staging_branch_job_idx").on(t.repoId, t.branch, t.jobId),
    index("embedding_index_staging_job_id_idx").on(t.jobId)],
);

/** Estimated daily AI usage for each authenticated user, keyed by UTC date. */
export const aiUsageDaily = pgTable(
  "ai_usage_daily",
  {
    userId: integer("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    usageDate: date("usage_date", { mode: "string" }).notNull(),
    requestCount: integer("request_count").notNull().default(0),
    estimatedTokens: integer("estimated_tokens").notNull().default(0),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.usageDate] })],
);

export const embeddingIndexes = pgTable(
  "embedding_indexes",
  {
    repoId: integer("repo_id")
      .notNull()
      .references(() => repositories.id, { onDelete: "cascade" }),
    branch: text("branch").notNull(),
    commitSha: text("commit_sha").notNull(),
    providerKey: text("provider_key").notNull(),
    model: text("model"),
    dimension: integer("dimension"),
    status: text("status").$type<"queued" | "indexing" | "ready" | "failed" | "stale">().notNull().default("queued"),
    error: text("error"),
    jobId: integer("job_id"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.repoId, t.branch] }),
    index("embedding_indexes_status_idx").on(t.status),
  ],
);

export const jobQueue = pgTable(
  "job_queue",
  {
    id: serial("id").primaryKey(),
    queue: text("queue").notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
    status: text("status").$type<"queued" | "active" | "done" | "failed">().notNull().default("queued"),
    runAt: timestamp("run_at", { withTimezone: true }).notNull().defaultNow(),
    attempts: integer("attempts").notNull().default(0),
    maxAttempts: integer("max_attempts").notNull().default(3),
    lockedAt: timestamp("locked_at", { withTimezone: true }),
    lockedBy: text("locked_by"),
    error: text("error"),
    result: jsonb("result").$type<Record<string, unknown> | null>(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("job_queue_status_idx").on(t.status, t.runAt),
    index("job_queue_active_plan_intent_idx")
      .on(sql`(${t.payload}->>'intentId')`)
      .where(sql`${t.queue} = 'intent_plan' AND ${t.status} IN ('queued', 'active')`),
  ],
);

export const jobRuns = pgTable(
  "job_runs",
  {
    id: serial("id").primaryKey(),
    jobQueueId: integer("job_queue_id").references(() => jobQueue.id, { onDelete: "cascade" }),
    type: text("type").$type<JobRunType>().notNull(),
    repoId: integer("repo_id").references(() => repositories.id, { onDelete: "cascade" }),
    prId: integer("pr_id").references(() => pullRequests.id, { onDelete: "cascade" }),
    status: text("status").$type<JobStatus>().notNull().default("queued"),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
    result: jsonb("result").$type<Record<string, unknown> | null>(),
    error: text("error"),
    queuedAt: timestamp("queued_at", { withTimezone: true }).notNull().defaultNow(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (t) => [
    index("job_runs_type_idx").on(t.type),
    index("job_runs_pr_idx").on(t.prId),
  ],
);

export const jobEvents = pgTable(
  "job_events",
  {
    id: serial("id").primaryKey(),
    jobRunId: integer("job_run_id")
      .notNull()
      .references(() => jobRuns.id, { onDelete: "cascade" }),
    level: text("level").$type<"info" | "warn" | "error">().notNull().default("info"),
    message: text("message").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("job_events_run_idx").on(t.jobRunId, t.id)],
);

export const previews = pgTable(
  "previews",
  {
    id: serial("id").primaryKey(),
    repoId: integer("repo_id")
      .notNull()
      .references(() => repositories.id, { onDelete: "cascade" }),
    prId: integer("pr_id").references(() => pullRequests.id, { onDelete: "cascade" }),
    branch: text("branch").notNull(),
    commitSha: text("commit_sha").notNull(),
    status: text("status").$type<PreviewStatus>().notNull().default("queued"),
    adapter: text("adapter").$type<"docker" | "process">().notNull().default("process"),
    buildLog: jsonb("build_log").$type<Array<{ t: string; line: string }>>().notNull().default([]),
    exitCode: integer("exit_code"),
    durationMs: integer("duration_ms"),
    url: text("url"),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
  },
  (t) => [index("previews_pr_idx").on(t.prId)],
);

export const activities = pgTable(
  "activities",
  {
    id: serial("id").primaryKey(),
    repoId: integer("repo_id").references(() => repositories.id, { onDelete: "cascade" }),
    userId: integer("user_id").references(() => users.id, { onDelete: "set null" }),
    type: text("type").notNull(),
    data: jsonb("data").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("activities_repo_idx").on(t.repoId, t.id)],
);
