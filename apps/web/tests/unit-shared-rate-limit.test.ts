import { describe, expect, it } from "vitest";
import {
  checkSharedSlidingWindowRateLimit,
  type LocalRateLimitAttempt,
  type SharedRateLimitRedis,
} from "../../packages/db/src/shared-rate-limit";

describe("shared sliding-window rate limits", () => {
  it("replays outage attempts from multiple replicas before admitting new traffic", async () => {
    let redisAvailable = false;
    const sortedSets = new Map<string, Map<string, number>>();
    const redis: SharedRateLimitRedis = {
      async eval(_script, _keyCount, ...args) {
        const [keyValue, windowValue, limitValue, pendingValue, requestIdValue] = args;
        const key = String(keyValue);
        const windowMs = Number(windowValue);
        const limit = Number(limitValue);
        const pending = JSON.parse(String(pendingValue)) as string[];
        const requestId = String(requestIdValue);
        const now = Date.now();
        const attempts = sortedSets.get(key) ?? new Map<string, number>();
        sortedSets.set(key, attempts);

        for (const id of pending) attempts.set(id, now);
        for (const [id, timestamp] of attempts) {
          if (timestamp <= now - windowMs) attempts.delete(id);
        }

        if (attempts.size >= limit) {
          const oldest = Math.min(...attempts.values());
          return [0, Math.max(1, Math.ceil((oldest + windowMs - now) / 1000))];
        }
        attempts.set(requestId, now);
        return [1, 0];
      },
    };
    const redisProvider = async () => redisAvailable ? redis : null;
    const firstReplica = new Map<string, LocalRateLimitAttempt[]>();
    const secondReplica = new Map<string, LocalRateLimitAttempt[]>();
    const check = (attemptsByKey: Map<string, LocalRateLimitAttempt[]>) => checkSharedSlidingWindowRateLimit({
      redis: redisProvider,
      key: "installation:signup:client",
      attemptsByKey,
      bucket: "client",
      limit: 5,
      windowMs: 60_000,
    });

    for (let attempt = 0; attempt < 2; attempt++) {
      expect((await check(firstReplica)).allowed).toBe(true);
      expect((await check(secondReplica)).allowed).toBe(true);
    }

    redisAvailable = true;
    expect((await check(firstReplica)).allowed).toBe(true);
    const afterRedisRecovery = await check(secondReplica);
    expect(afterRedisRecovery.allowed).toBe(false);
    expect(afterRedisRecovery.retryAfterSeconds).toBeGreaterThan(0);
  });
});
