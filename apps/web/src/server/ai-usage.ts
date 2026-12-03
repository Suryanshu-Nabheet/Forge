import { NextResponse } from "next/server";
import type { AiUsageLimit } from "@forge/db";
import { aiProviderFailureMessage, isAiProviderRateLimit, isAiProviderTimeout } from "@forge/ai";

/** Estimate text tokens conservatively from UTF-8 bytes. Provider totals may differ. */
export function estimateAiTokens(text: string): number {
  const bytes = new TextEncoder().encode(text).length;
  return bytes === 0 ? 0 : Math.ceil(bytes / 3);
}

export function aiUsageLimitResponse(limit: AiUsageLimit): NextResponse {
  return NextResponse.json({
    error: limit.message,
    code: limit.code,
    usage: {
      requestsUsed: limit.requestCount,
      requestsPerDay: limit.requestLimit,
      estimatedTokensUsed: limit.estimatedTokens,
      estimatedTokensPerDay: limit.tokenLimit,
      resetsAt: limit.resetAt,
    },
  }, {
    status: 429,
    headers: { "Retry-After": String(limit.retryAfterSeconds) },
  });
}

export function aiProviderFailureResponse(error: unknown, operation: string): NextResponse {
  if (isAiProviderTimeout(error)) {
    return NextResponse.json({ error: aiProviderFailureMessage(error, operation), code: "AI_PROVIDER_TIMEOUT" }, { status: 504 });
  }
  if (isAiProviderRateLimit(error)) {
    return NextResponse.json(
      { error: aiProviderFailureMessage(error, operation), code: "AI_PROVIDER_RATE_LIMIT" },
      { status: 429, headers: { "Retry-After": "30" } },
    );
  }
  return NextResponse.json({ error: aiProviderFailureMessage(error, operation) }, { status: 503 });
}
