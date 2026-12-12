export interface RetryingInitializerOptions {
  baseDelayMs?: number;
  maxDelayMs?: number;
  now?: () => number;
}

/** Share an initialization attempt and retry failures with bounded backoff. */
export function createRetryingInitializer<T>(
  initialize: () => Promise<T>,
  { baseDelayMs = 1_000, maxDelayMs = 30_000, now = Date.now }: RetryingInitializerOptions = {},
): () => Promise<T | null> {
  let value: T | null = null;
  let attempt: Promise<T | null> | null = null;
  let retryAt = 0;
  let failures = 0;

  return async () => {
    if (value !== null) return value;
    if (attempt) return attempt;
    if (now() < retryAt) return null;

    attempt = initialize().then((ready) => {
      value = ready;
      failures = 0;
      retryAt = 0;
      return ready;
    }).catch(() => {
      failures += 1;
      const delay = Math.min(baseDelayMs * (2 ** (failures - 1)), maxDelayMs);
      retryAt = now() + delay;
      return null;
    }).finally(() => {
      attempt = null;
    });
    return attempt;
  };
}
