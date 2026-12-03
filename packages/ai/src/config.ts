const DEFAULT_AI_TIMEOUT_MS = 30_000;
const MAX_AI_TIMEOUT_MS = 120_000;

/** Provider request timeout; configurable for slower self-hosted endpoints. */
export function aiProviderTimeoutMs(): number {
  const value = Number(process.env.FORGE_AI_TIMEOUT_MS);
  if (!Number.isSafeInteger(value) || value <= 0) return DEFAULT_AI_TIMEOUT_MS;
  return Math.min(value, MAX_AI_TIMEOUT_MS);
}
