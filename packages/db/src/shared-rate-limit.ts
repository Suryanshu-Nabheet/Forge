import { randomBytes } from "node:crypto";

export interface LocalRateLimitAttempt {
  id: string;
  timestamp: number;
}

export interface LocalLoginAttempt {
  id: string;
  timestamp: number;
  status: "pending" | "failed";
}

export interface SharedLoginAttemptDecision {
  allowed: boolean;
  retryAfterSeconds: number;
}

export interface RateLimitDecision {
  allowed: boolean;
  retryAfterSeconds: number;
}

export interface SharedRateLimitRedis {
  eval(script: string, numberOfKeys: number, ...args: Array<string | number>): Promise<unknown>;
}

const SHARED_LOGIN_ATTEMPT_SCRIPT = `
local key = KEYS[1]
local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
local window = tonumber(ARGV[1])
local limit = tonumber(ARGV[2])
local recovered = cjson.decode(ARGV[3])
for _, attempt in ipairs(recovered) do
  local suffix = attempt.status == 'failed' and ':f' or ':p'
  redis.call('ZADD', key, now, attempt.id .. suffix)
end
redis.call('ZREMRANGEBYSCORE', key, '-inf', now - window)
local count = redis.call('ZCARD', key)
if count >= limit then
  local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
  local retry = window - (now - tonumber(oldest[2]))
  redis.call('PEXPIRE', key, window + 1000)
  return {0, math.max(1, math.ceil(retry / 1000))}
end
redis.call('ZADD', key, now, ARGV[4] .. ':p')
redis.call('PEXPIRE', key, window + 1000)
return {1, 0}
`;

/** Merge attempts recorded during a Redis outage before reserving a new login check. */
export async function reserveSharedLoginAttempt(options: {
  redis: SharedRateLimitRedis;
  key: string;
  attemptsByKey: Map<string, LocalLoginAttempt[]>;
  bucket: string;
  reservationId: string;
  limit: number;
  windowMs: number;
}): Promise<SharedLoginAttemptDecision | null> {
  const { redis, key, attemptsByKey, bucket, reservationId, limit, windowMs } = options;
  const cutoff = Date.now() - windowMs;
  const existing = attemptsByKey.get(bucket) ?? [];
  const recovered = existing.filter((attempt) => attempt.timestamp > cutoff);
  if (recovered.length !== existing.length) {
    if (recovered.length === 0) attemptsByKey.delete(bucket);
    else attemptsByKey.set(bucket, recovered);
  }

  try {
    const result = await redis.eval(
      SHARED_LOGIN_ATTEMPT_SCRIPT,
      1,
      key,
      String(windowMs),
      String(limit),
      JSON.stringify(recovered.map(({ id, status }) => ({ id, status }))),
      reservationId,
    );
    if (!Array.isArray(result) || result.length < 2) throw new Error("invalid Redis login limiter response");

    if (recovered.length > 0) {
      const mergedIds = new Set(recovered.map((attempt) => attempt.id));
      const remaining = (attemptsByKey.get(bucket) ?? []).filter((attempt) => !mergedIds.has(attempt.id));
      if (remaining.length === 0) attemptsByKey.delete(bucket);
      else attemptsByKey.set(bucket, remaining);
    }

    return {
      allowed: Number(result[0]) === 1,
      retryAfterSeconds: Math.max(0, Number(result[1]) || 0),
    };
  } catch {
    // Keep local attempts intact so the next successful Redis call can replay them.
    return null;
  }
}

const MAX_TRACKED_KEYS = 10_000;

const SHARED_RATE_LIMIT_SCRIPT = `
local key = KEYS[1]
local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
local window = tonumber(ARGV[1])
local limit = tonumber(ARGV[2])
local pending = cjson.decode(ARGV[3])
for _, id in ipairs(pending) do
  -- Outage attempts are anchored to recovery time so clock skew between
  -- replicas cannot make an active local bucket expire early.
  redis.call('ZADD', key, now, id)
end
redis.call('ZREMRANGEBYSCORE', key, '-inf', now - window)
local count = redis.call('ZCARD', key)
if count >= limit then
  local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
  local retry = window - (now - tonumber(oldest[2]))
  redis.call('PEXPIRE', key, window + 1000)
  return {0, math.max(1, math.ceil(retry / 1000))}
end
redis.call('ZADD', key, now, ARGV[4])
redis.call('PEXPIRE', key, window + 1000)
return {1, 0}
`;

function localSlidingWindowRateLimit(
  attemptsByKey: Map<string, LocalRateLimitAttempt[]>,
  key: string,
  limit: number,
  windowMs: number,
  now = Date.now(),
): RateLimitDecision {
  const cutoff = now - windowMs;
  const attempts = (attemptsByKey.get(key) ?? []).filter((attempt) => attempt.timestamp > cutoff);
  if (attempts.length >= limit) {
    attemptsByKey.set(key, attempts);
    return {
      allowed: false,
      retryAfterSeconds: Math.max(1, Math.ceil((attempts[0]!.timestamp + windowMs - now) / 1000)),
    };
  }

  if (!attemptsByKey.has(key) && attemptsByKey.size >= MAX_TRACKED_KEYS) {
    for (const [bucket, values] of attemptsByKey) {
      const fresh = values.filter((attempt) => attempt.timestamp > cutoff);
      if (fresh.length === 0) attemptsByKey.delete(bucket);
      else attemptsByKey.set(bucket, fresh);
    }
    if (attemptsByKey.size >= MAX_TRACKED_KEYS) {
      const oldest = attemptsByKey.keys().next().value;
      if (oldest !== undefined) attemptsByKey.delete(oldest);
    }
  }
  attempts.push({ id: randomBytes(16).toString("hex"), timestamp: now });
  attemptsByKey.set(key, attempts);
  return { allowed: true, retryAfterSeconds: 0 };
}

export async function checkSharedSlidingWindowRateLimit(options: {
  redis: () => Promise<SharedRateLimitRedis | null>;
  key: string;
  attemptsByKey: Map<string, LocalRateLimitAttempt[]>;
  bucket: string;
  limit: number;
  windowMs: number;
}): Promise<RateLimitDecision> {
  const { redis, key, attemptsByKey, bucket, limit, windowMs } = options;
  const cutoff = Date.now() - windowMs;
  const existing = attemptsByKey.get(bucket) ?? [];
  const pending = existing.filter((attempt) => attempt.timestamp > cutoff);
  if (pending.length !== existing.length) {
    if (pending.length === 0) attemptsByKey.delete(bucket);
    else attemptsByKey.set(bucket, pending);
  }

  const client = await redis();
  if (client) {
    try {
      const result = await client.eval(
        SHARED_RATE_LIMIT_SCRIPT,
        1,
        key,
        String(windowMs),
        String(limit),
        JSON.stringify(pending.map((attempt) => attempt.id)),
        randomBytes(16).toString("hex"),
      );
      if (!Array.isArray(result) || result.length < 2) throw new Error("invalid Redis rate limit response");
      if (pending.length > 0) {
        const merged = new Set(pending.map((attempt) => attempt.id));
        const remaining = (attemptsByKey.get(bucket) ?? []).filter((attempt) => !merged.has(attempt.id));
        if (remaining.length === 0) attemptsByKey.delete(bucket);
        else attemptsByKey.set(bucket, remaining);
      }
      return { allowed: Number(result[0]) === 1, retryAfterSeconds: Math.max(0, Number(result[1]) || 0) };
    } catch {
      // Keep the outage attempts locally so the next successful Redis call
      // can merge them into the shared window before admitting new traffic.
    }
  }
  return localSlidingWindowRateLimit(attemptsByKey, bucket, limit, windowMs);
}
