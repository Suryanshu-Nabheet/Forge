import { describe, expect, it } from "vitest";
import Redis from "ioredis";
import {
  checkSharedSlidingWindowRateLimit,
  reserveSharedLoginAttempt,
  type LocalLoginAttempt,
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

  it("replays account lockout failures and pending reservations before admitting a login after Redis recovers", async () => {
    const localAttempts = new Map<string, LocalLoginAttempt[]>([["account+ip", [
      { id: "failed-one", timestamp: Date.now(), status: "failed" },
      { id: "failed-two", timestamp: Date.now(), status: "failed" },
      { id: "failed-three", timestamp: Date.now(), status: "failed" },
      { id: "failed-four", timestamp: Date.now(), status: "failed" },
      { id: "pending-five", timestamp: Date.now(), status: "pending" },
    ]]]);
    const recovered = new Map<string, number>();
    let replayed: Array<{ id: string; status: "pending" | "failed" }> = [];
    const redis: SharedRateLimitRedis = {
      async eval(_script, _keyCount, ...args) {
        const [key, window, limit, attemptsJson] = args;
        replayed = JSON.parse(String(attemptsJson)) as typeof replayed;
        const now = Date.now();
        for (const attempt of replayed) {
          recovered.set(`${String(key)}:${attempt.id}${attempt.status === "failed" ? ":f" : ":p"}`, now);
        }
        for (const [member, timestamp] of recovered) {
          if (now - timestamp >= Number(window)) recovered.delete(member);
        }
        return [recovered.size >= Number(limit) ? 0 : 1, recovered.size >= Number(limit) ? 60 : 0];
      },
    };

    const result = await reserveSharedLoginAttempt({
      redis,
      key: "installation:login:account+ip",
      attemptsByKey: localAttempts,
      bucket: "account+ip",
      reservationId: "recovery-request",
      limit: 5,
      windowMs: 60_000,
    });

    expect(result).toEqual({ allowed: false, retryAfterSeconds: 60 });
    expect(replayed).toEqual([
      { id: "failed-one", status: "failed" },
      { id: "failed-two", status: "failed" },
      { id: "failed-three", status: "failed" },
      { id: "failed-four", status: "failed" },
      { id: "pending-five", status: "pending" },
    ]);
    expect(recovered.size).toBe(5);
    expect(localAttempts.has("account+ip")).toBe(false);
  });

  it.skipIf(!process.env.FORGE_TEST_REDIS_URL)("applies account lockout recovery to real Redis atomically", async () => {
    const redis = new Redis(process.env.FORGE_TEST_REDIS_URL!, { maxRetriesPerRequest: 1 });
    const key = `forge:test:login-recovery:${process.pid}:${Date.now()}`;
    const attemptsByKey = new Map<string, LocalLoginAttempt[]>([["account+ip", [
      { id: "failed-a", timestamp: Date.now(), status: "failed" },
      { id: "failed-b", timestamp: Date.now(), status: "failed" },
      { id: "failed-c", timestamp: Date.now(), status: "failed" },
      { id: "failed-d", timestamp: Date.now(), status: "failed" },
      { id: "pending-e", timestamp: Date.now(), status: "pending" },
    ]]]);

    try {
      const result = await reserveSharedLoginAttempt({
        redis,
        key,
        attemptsByKey,
        bucket: "account+ip",
        reservationId: "new-attempt",
        limit: 5,
        windowMs: 60_000,
      });
      expect(result).toEqual({ allowed: false, retryAfterSeconds: 60 });
      expect(await redis.zrange(key, 0, -1)).toEqual([
        "failed-a:f",
        "failed-b:f",
        "failed-c:f",
        "failed-d:f",
        "pending-e:p",
      ]);
      expect(await redis.pttl(key)).toBeGreaterThan(0);
    } finally {
      await redis.del(key);
      await redis.quit();
    }
  });
});
