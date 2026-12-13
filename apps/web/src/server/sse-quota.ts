import { redisDeploymentPrefix } from "@forge/shared";

export const SSE_CONNECTIONS_PER_USER = 5;
export const SSE_QUOTA_LEASE_MS = 60_000;
export const SSE_QUOTA_RENEW_MS = 15_000;

export interface SseQuotaRedisClient {
  eval(script: string, numberOfKeys: number, ...args: Array<string | number>): Promise<unknown>;
}

export interface SseQuotaCommands {
  reserve(userId: number, leaseId: string, maxConnections: number, leaseMs: number): Promise<boolean>;
  renew(userId: number, leaseId: string, leaseMs: number): Promise<boolean>;
  release(userId: number, leaseId: string): Promise<void>;
}

const RESERVE_SCRIPT = `
  local key = KEYS[1]
  local time = redis.call('TIME')
  local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
  local maximum = tonumber(ARGV[1])
  local leaseId = ARGV[2]
  local leaseMs = tonumber(ARGV[3])
  local keyTtl = tonumber(ARGV[4])
  local reaped = redis.call('ZREMRANGEBYSCORE', key, '-inf', now)
  if not redis.call('ZSCORE', key, leaseId) and redis.call('ZCARD', key) >= maximum then
    return {0, reaped}
  end
  redis.call('ZADD', key, now + leaseMs, leaseId)
  redis.call('PEXPIRE', key, keyTtl)
  return {1, reaped}
`;

const RENEW_SCRIPT = `
  local key = KEYS[1]
  local time = redis.call('TIME')
  local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
  local leaseId = ARGV[1]
  local leaseMs = tonumber(ARGV[2])
  local keyTtl = tonumber(ARGV[3])
  local reaped = redis.call('ZREMRANGEBYSCORE', key, '-inf', now)
  if not redis.call('ZSCORE', key, leaseId) then return {0, reaped} end
  redis.call('ZADD', key, now + leaseMs, leaseId)
  redis.call('PEXPIRE', key, keyTtl)
  return {1, reaped}
`;

const RELEASE_SCRIPT = `
  local key = KEYS[1]
  redis.call('ZREM', key, ARGV[1])
  if redis.call('ZCARD', key) == 0 then redis.call('DEL', key) end
  return 1
`;

/** Atomic Redis leases extend the per-user stream cap across server replicas. */
export function createSseQuotaCommands(
  redis: SseQuotaRedisClient,
  deploymentId?: string,
  onExpiredLeases: (count: number) => void = () => {},
): SseQuotaCommands {
  const prefix = redisDeploymentPrefix(deploymentId);
  return {
    async reserve(userId, leaseId, maxConnections, leaseMs) {
      const result = await redis.eval(
        RESERVE_SCRIPT,
        1,
        quotaKey(userId, prefix),
        maxConnections,
        leaseId,
        leaseMs,
        leaseMs * 2,
      );
      const [reserved, expired] = Array.isArray(result) ? result : [result, 0];
      if (Number(expired) > 0) onExpiredLeases(Number(expired));
      return Number(reserved) === 1;
    },
    async renew(userId, leaseId, leaseMs) {
      const result = await redis.eval(
        RENEW_SCRIPT,
        1,
        quotaKey(userId, prefix),
        leaseId,
        leaseMs,
        leaseMs * 2,
      );
      const [renewed, expired] = Array.isArray(result) ? result : [result, 0];
      if (Number(expired) > 0) onExpiredLeases(Number(expired));
      return Number(renewed) === 1;
    },
    async release(userId, leaseId) {
      await redis.eval(RELEASE_SCRIPT, 1, quotaKey(userId, prefix), leaseId);
    },
  };
}

function quotaKey(userId: number, prefix: string): string {
  return `${prefix}sse:connections:${userId}`;
}
