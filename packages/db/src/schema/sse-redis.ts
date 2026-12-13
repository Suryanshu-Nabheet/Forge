import { pgTable, text, timestamp } from "drizzle-orm/pg-core";

/** Durable Redis generation markers for fail-closed SSE lease recovery. */
export const sseRedisEpochs = pgTable("sse_redis_epochs", {
  deploymentId: text("deployment_id").primaryKey(),
  epoch: text("epoch").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});
