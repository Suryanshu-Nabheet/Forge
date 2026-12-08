// Atomic per-user, per-UTC-day request and estimated token budgets.

import { sql } from "drizzle-orm";
import { db, type DbSession } from "./db";

export type AiUsageLimitCode = "AI_DAILY_REQUEST_LIMIT" | "AI_DAILY_TOKEN_LIMIT";

export interface AiUsageResult {
  allowed: true;
  requestCount: number;
  estimatedTokens: number;
  requestLimit: number;
  tokenLimit: number;
  resetAt: string;
}

export interface AiUsageLimit {
  allowed: false;
  code: AiUsageLimitCode;
  message: string;
  requestCount: number;
  estimatedTokens: number;
  requestLimit: number;
  tokenLimit: number;
  retryAfterSeconds: number;
  resetAt: string;
}

export type AiUsageDecision = AiUsageResult | AiUsageLimit;

const DEFAULT_REQUEST_LIMIT = 100;
const DEFAULT_TOKEN_LIMIT = 100_000;

function configuredLimit(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 0 ? value : fallback;
}

export function aiUsageLimits() {
  return {
    requestsPerUserDay: configuredLimit("FORGE_AI_REQUESTS_PER_USER_DAY", DEFAULT_REQUEST_LIMIT),
    tokensPerUserDay: configuredLimit("FORGE_AI_TOKENS_PER_USER_DAY", DEFAULT_TOKEN_LIMIT),
  };
}

/**
 * Atomically admit and charge one AI operation. Token cost is a conservative
 * estimate made by the caller from provider input and configured output caps.
 */
export async function consumeAiUsage(
  userId: number,
  estimatedTokens: number,
  now = new Date(),
  database: DbSession = db,
): Promise<AiUsageDecision> {
  const { requestsPerUserDay, tokensPerUserDay } = aiUsageLimits();
  const tokenCost = Number.isSafeInteger(estimatedTokens) && estimatedTokens > 0 ? estimatedTokens : 0;
  const usageDate = now.toISOString().slice(0, 10);
  const resetAt = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1)).toISOString();
  const retryAfterSeconds = Math.max(1, Math.ceil((Date.parse(resetAt) - now.getTime()) / 1000));

  const updated = await database.execute(sql`
    INSERT INTO ai_usage_daily (user_id, usage_date, request_count, estimated_tokens, updated_at)
    SELECT ${userId}, ${usageDate}::date, 1, ${tokenCost}, ${now}
    WHERE ${requestsPerUserDay}::integer > 0
      AND ${tokenCost}::integer <= ${tokensPerUserDay}::integer
    ON CONFLICT (user_id, usage_date) DO UPDATE
      SET request_count = ai_usage_daily.request_count + 1,
          estimated_tokens = ai_usage_daily.estimated_tokens + ${tokenCost},
          updated_at = ${now}
      WHERE ai_usage_daily.request_count < ${requestsPerUserDay}
        AND ai_usage_daily.estimated_tokens + ${tokenCost} <= ${tokensPerUserDay}
    RETURNING request_count, estimated_tokens
  `);
  const accepted = updated.rows[0] as { request_count: number; estimated_tokens: number } | undefined;
  if (accepted) {
    return {
      allowed: true,
      requestCount: Number(accepted.request_count),
      estimatedTokens: Number(accepted.estimated_tokens),
      requestLimit: requestsPerUserDay,
      tokenLimit: tokensPerUserDay,
      resetAt,
    };
  }

  const current = await database.execute(sql`
    SELECT request_count, estimated_tokens
    FROM ai_usage_daily
    WHERE user_id = ${userId} AND usage_date = ${usageDate}::date
  `);
  const usage = current.rows[0] as { request_count: number; estimated_tokens: number } | undefined;
  const requestCount = Number(usage?.request_count ?? 0);
  const usedTokens = Number(usage?.estimated_tokens ?? 0);
  const requestLimitReached = requestCount >= requestsPerUserDay;
  const code: AiUsageLimitCode = requestLimitReached ? "AI_DAILY_REQUEST_LIMIT" : "AI_DAILY_TOKEN_LIMIT";
  const message = requestLimitReached
    ? `Daily AI request limit reached (${requestsPerUserDay} per day). It resets at ${resetAt}.`
    : `Daily AI token budget reached (${tokensPerUserDay} estimated tokens per day). Shorten the request or try again after ${resetAt}.`;

  return {
    allowed: false,
    code,
    message,
    requestCount,
    estimatedTokens: usedTokens,
    requestLimit: requestsPerUserDay,
    tokenLimit: tokensPerUserDay,
    retryAfterSeconds,
    resetAt,
  };
}
