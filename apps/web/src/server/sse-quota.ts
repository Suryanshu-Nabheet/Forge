import { randomUUID } from "node:crypto";
import { redisDeploymentPrefix } from "@forge/shared";

export const SSE_CONNECTIONS_PER_USER = 5;
export const SSE_QUOTA_LEASE_MS = 60_000;
export const SSE_QUOTA_RENEW_MS = 15_000;
export const MAX_SSE_QUOTA_LEGACY_SCAN_PAGES = 100;

export interface SseQuotaRedisClient {
  eval(script: string, numberOfKeys: number, ...args: Array<string | number>): Promise<unknown>;
}

export interface SseQuotaEpochRedisClient extends SseQuotaRedisClient {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<string | null>;
  set(key: string, value: string, expirationMode: "PX", milliseconds: number, condition: "NX"): Promise<string | null>;
  scan(cursor: string, matchToken: "MATCH", pattern: string, countToken: "COUNT", count: string | number): Promise<[string, string[]]>;
}

export interface SseQuotaCommands {
  reserve(userId: number, leaseId: string, maxConnections: number, leaseMs: number): Promise<boolean>;
  renew(userId: number, leaseId: string, leaseMs: number): Promise<boolean>;
  release(userId: number, leaseId: string): Promise<void>;
}

const RESERVE_SCRIPT = `
  local key = KEYS[1]
  local epochKey = KEYS[2]
  local recoveryKey = KEYS[3]
  local expectedEpoch = ARGV[5]
  local recoveryGraceMs = tonumber(ARGV[6])
  if redis.call('GET', epochKey) ~= expectedEpoch then
    redis.call('SET', recoveryKey, '1', 'PX', recoveryGraceMs, 'NX')
    redis.call('SET', epochKey, expectedEpoch)
    return {-1, 0}
  end
  if redis.call('EXISTS', recoveryKey) == 1 then return {-1, 0} end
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
  local epochKey = KEYS[2]
  local recoveryKey = KEYS[3]
  local expectedEpoch = ARGV[4]
  local recoveryGraceMs = tonumber(ARGV[5])
  if redis.call('GET', epochKey) ~= expectedEpoch then
    redis.call('SET', recoveryKey, '1', 'PX', recoveryGraceMs, 'NX')
    redis.call('SET', epochKey, expectedEpoch)
    return {-1, 0}
  end
  if redis.call('EXISTS', recoveryKey) == 1 then return {-1, 0} end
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

const RECOVERY_LOCK_NAMESPACE = 0x53534551; // "SSEQ"

export function sseQuotaDeploymentKeys(deploymentId?: string): { epoch: string; recovery: string } {
  const prefix = redisDeploymentPrefix(deploymentId);
  return { epoch: `${prefix}sse:lease-epoch`, recovery: `${prefix}sse:lease-recovery` };
}

/**
 * Persist the expected Redis epoch outside Redis so a total Redis data loss
 * cannot look like a fresh, empty installation. A recovery guard then holds
 * admissions closed for one lease lifetime while existing streams observe
 * their missing lease and close.
 */
export async function initializeSseQuotaEpoch(
  redis: SseQuotaEpochRedisClient,
  deploymentId: string | undefined,
  recoveryGraceMs: number,
): Promise<string> {
  const normalizedId = deploymentId?.trim() || "default";
  const prefix = redisDeploymentPrefix(normalizedId);
  const keys = sseQuotaDeploymentKeys(normalizedId);
  const { sseRedisEpochs, withAdvisoryLock } = await import("@forge/db");
  const { eq } = await import("drizzle-orm");

  return withAdvisoryLock(RECOVERY_LOCK_NAMESPACE, `sse-quota-epoch:${normalizedId}`, async (session) => {
    const state = (await session.select({ epoch: sseRedisEpochs.epoch })
      .from(sseRedisEpochs)
      .where(eq(sseRedisEpochs.deploymentId, normalizedId))
      .limit(1))[0];
    const redisEpoch = await redis.get(keys.epoch);

    if (state) {
      if (redisEpoch === state.epoch) return state.epoch;
      await markQuotaRecovery(redis, keys, state.epoch, recoveryGraceMs);
      return state.epoch;
    }

    const hasLegacyLeases = await hasLegacySseQuotaLeases(redis, `${prefix}sse:connections:*`);
    const epoch = randomUUID();
    await session.insert(sseRedisEpochs).values({ deploymentId: normalizedId, epoch });
    if (redisEpoch !== null || hasLegacyLeases) {
      await redis.set(keys.recovery, "1", "PX", recoveryGraceMs, "NX");
    }
    await redis.set(keys.epoch, epoch);
    return epoch;
  });
}

async function markQuotaRecovery(
  redis: SseQuotaEpochRedisClient,
  keys: { epoch: string; recovery: string },
  expectedEpoch: string,
  recoveryGraceMs: number,
): Promise<void> {
  await redis.set(keys.recovery, "1", "PX", recoveryGraceMs, "NX");
  await redis.set(keys.epoch, expectedEpoch);
}

export async function hasLegacySseQuotaLeases(redis: Pick<SseQuotaEpochRedisClient, "scan">, pattern: string): Promise<boolean> {
  let cursor = "0";
  let pages = 0;
  do {
    const [nextCursor, keys] = await redis.scan(cursor, "MATCH", pattern, "COUNT", 100);
    pages += 1;
    if (keys.length > 0) return true;
    cursor = nextCursor;
    if (cursor !== "0" && pages >= MAX_SSE_QUOTA_LEGACY_SCAN_PAGES) {
      throw new Error(`SSE quota startup scan exceeded ${MAX_SSE_QUOTA_LEGACY_SCAN_PAGES} Redis pages; isolate Forge keys or clean up legacy SSE leases before retrying`);
    }
  } while (cursor !== "0");
  return false;
}

/** Atomic Redis leases extend the per-user stream cap across server replicas. */
export function createSseQuotaCommands(
  redis: SseQuotaRedisClient,
  deploymentId?: string,
  epoch = "legacy",
  onExpiredLeases: (count: number) => void = () => {},
  recoveryGraceMs = SSE_QUOTA_LEASE_MS,
): SseQuotaCommands {
  const prefix = redisDeploymentPrefix(deploymentId);
  const epochKeys = sseQuotaDeploymentKeys(deploymentId);
  return {
    async reserve(userId, leaseId, maxConnections, leaseMs) {
      const result = await redis.eval(
        RESERVE_SCRIPT,
        3,
        quotaKey(userId, prefix),
        epochKeys.epoch,
        epochKeys.recovery,
        maxConnections,
        leaseId,
        leaseMs,
        leaseMs * 2,
        epoch,
        recoveryGraceMs,
      );
      const [reserved, expired] = Array.isArray(result) ? result : [result, 0];
      if (Number(expired) > 0) onExpiredLeases(Number(expired));
      if (Number(reserved) === -1) throw new Error("SSE quota is recovering after Redis lease state loss");
      return Number(reserved) === 1;
    },
    async renew(userId, leaseId, leaseMs) {
      const result = await redis.eval(
        RENEW_SCRIPT,
        3,
        quotaKey(userId, prefix),
        epochKeys.epoch,
        epochKeys.recovery,
        leaseId,
        leaseMs,
        leaseMs * 2,
        epoch,
        recoveryGraceMs,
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
