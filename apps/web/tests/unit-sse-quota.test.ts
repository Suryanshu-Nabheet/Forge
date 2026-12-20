import { randomInt } from "node:crypto";
import Redis from "ioredis";
import { describe, expect, it, vi } from "vitest";
import { createSseQuotaCommands, hasLegacySseQuotaLeases, initializeSseQuotaEpoch, MAX_SSE_QUOTA_LEGACY_SCAN_PAGES, SSE_QUOTA_LEASE_MS, sseQuotaDeploymentKeys, type SseQuotaEpochRedisClient } from "../src/server/sse-quota";
import { createSseFanout, type SseFanoutPublisher } from "../src/server/sse-fanout";
import { testDbDsn } from "./helpers/db";

const configuredRedisUrl = process.env.FORGE_TEST_REDIS_URL;

describe("SSE Redis deployment isolation", () => {
  it("uses independent lease keys for separate deployments sharing one Redis client", async () => {
    const evalMock = vi.fn(async () => 1);
    const redis = { eval: evalMock };
    const first = createSseQuotaCommands(redis, "forge-east", "east-epoch");
    const second = createSseQuotaCommands(redis, "forge-west", "west-epoch");

    await first.reserve(42, "lease-a", 1, 60_000);
    await second.reserve(42, "lease-b", 1, 60_000);

    expect(evalMock.mock.calls[0]?.[2]).toBe("forge:forge-east:sse:connections:42");
    expect(evalMock.mock.calls[1]?.[2]).toBe("forge:forge-west:sse:connections:42");
  });
});

describe("legacy SSE quota lease discovery", () => {
  it("stops as soon as it finds a legacy lease", async () => {
    const scan = vi.fn()
      .mockResolvedValueOnce(["42", []])
      .mockResolvedValueOnce(["0", ["forge:team:sse:connections:17"]]);

    await expect(hasLegacySseQuotaLeases({ scan }, "forge:team:sse:connections:*")).resolves.toBe(true);
    expect(scan).toHaveBeenCalledTimes(2);
    expect(scan).toHaveBeenNthCalledWith(1, "0", "MATCH", "forge:team:sse:connections:*", "COUNT", 100);
  });

  it("fails closed after the bounded scan budget when no legacy lease was found", async () => {
    const scan = vi.fn(async (cursor: string) => [String(Number(cursor) + 1), []] as [string, string[]]);

    await expect(hasLegacySseQuotaLeases({ scan }, "forge:team:sse:connections:*"))
      .rejects.toThrow(`SSE quota startup scan exceeded ${MAX_SSE_QUOTA_LEGACY_SCAN_PAGES} Redis pages`);
    expect(scan).toHaveBeenCalledTimes(MAX_SSE_QUOTA_LEGACY_SCAN_PAGES);
  });

  it("returns no legacy leases when a bounded scan completes", async () => {
    const scan = vi.fn()
      .mockResolvedValueOnce(["16", []])
      .mockResolvedValueOnce(["0", []]);

    await expect(hasLegacySseQuotaLeases({ scan }, "forge:team:sse:connections:*")).resolves.toBe(false);
    expect(scan).toHaveBeenCalledTimes(2);
  });
});

describe.skipIf(!configuredRedisUrl)("Redis SSE quota leases", () => {
  it("enforces one user limit across independent clients, releases slots, and reaps expired leases", async () => {
    const redisUrl = new URL(configuredRedisUrl!);
    redisUrl.pathname = "/14";
    const firstClient = new Redis(redisUrl.toString(), { lazyConnect: true, maxRetriesPerRequest: 1 });
    const secondClient = new Redis(redisUrl.toString(), { lazyConnect: true, maxRetriesPerRequest: 1 });
    const firstQuota = createSseQuotaCommands(firstClient, "quota-test-a", "quota-a-epoch");
    const secondQuota = createSseQuotaCommands(secondClient, "quota-test-a", "quota-a-epoch");
    const firstUserId = Date.now() + randomInt(1_000_000);
    const expiryUserId = firstUserId + 1;

    try {
      await Promise.all([firstClient.connect(), secondClient.connect()]);
      await firstClient.set(sseQuotaDeploymentKeys("quota-test-a").epoch, "quota-a-epoch");
      await firstClient.set(sseQuotaDeploymentKeys("quota-test-b").epoch, "quota-b-epoch");
      expect(await firstQuota.reserve(firstUserId, "replica-a-one", 2, 10_000)).toBe(true);
      expect(await secondQuota.reserve(firstUserId, "replica-b-two", 2, 10_000)).toBe(true);
      expect(await firstQuota.reserve(firstUserId, "replica-a-three", 2, 10_000)).toBe(false);
      expect(await secondQuota.renew(firstUserId, "replica-b-two", 10_000)).toBe(true);

      const isolatedQuota = createSseQuotaCommands(secondClient, "quota-test-b", "quota-b-epoch");
      expect(await isolatedQuota.reserve(firstUserId, "other-deployment", 1, 10_000)).toBe(true);
      await isolatedQuota.release(firstUserId, "other-deployment");

      await firstQuota.release(firstUserId, "replica-a-one");
      expect(await secondQuota.reserve(firstUserId, "replica-a-three", 2, 10_000)).toBe(true);

      const expiredCounts: number[] = [];
      const expiringQuota = createSseQuotaCommands(firstClient, "quota-test-a", "quota-a-epoch", (count) => expiredCounts.push(count));
      const checkingQuota = createSseQuotaCommands(secondClient, "quota-test-a", "quota-a-epoch", (count) => expiredCounts.push(count));
      expect(await expiringQuota.reserve(expiryUserId, "expired-lease", 1, 50)).toBe(true);
      // Keep the sorted-set key alive after the short lease expires so the
      // next reserve can observe and count it instead of Redis evicting the
      // entire key under a busy test runner.
      expect(await checkingQuota.reserve(expiryUserId, "expiry-key-keeper", 2, 10_000)).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(await checkingQuota.reserve(expiryUserId, "replacement-lease", 2, 10_000)).toBe(true);
      expect(expiredCounts.reduce((total, count) => total + count, 0)).toBe(1);
      await checkingQuota.release(expiryUserId, "replacement-lease");
    } finally {
      await Promise.all([
        firstQuota.release(firstUserId, "replica-a-one"),
        firstQuota.release(firstUserId, "replica-b-two"),
        firstQuota.release(firstUserId, "replica-a-three"),
        firstQuota.release(expiryUserId, "expired-lease"),
        firstQuota.release(expiryUserId, "expiry-key-keeper"),
        firstQuota.release(expiryUserId, "replacement-lease"),
      ]).catch(() => {});
      firstClient.disconnect();
      secondClient.disconnect();
    }
  });

  it("fails admission closed after Redis loses active SSE leases until the recovery grace expires", async () => {
    const redisUrl = new URL(configuredRedisUrl!);
    redisUrl.pathname = "/12";
    const client = new Redis(redisUrl.toString(), { lazyConnect: true, maxRetriesPerRequest: 1 });
    const deploymentId = `quota-recovery-${randomInt(1_000_000_000)}`;
    const epoch = `epoch-${randomInt(1_000_000_000)}`;
    const recoveryGraceMs = 200;
    const quota = createSseQuotaCommands(client, deploymentId, epoch, () => {}, recoveryGraceMs);
    const recoveryKeys = sseQuotaDeploymentKeys(deploymentId);

    try {
      await client.connect();
      await client.set(recoveryKeys.epoch, epoch);
      expect(await quota.reserve(73, "active-stream", 1, 5_000)).toBe(true);

      await client.flushdb();

      await expect(quota.reserve(73, "replacement-stream", 1, 5_000))
        .rejects.toThrow("SSE quota is recovering after Redis lease state loss");
      expect(await quota.renew(73, "active-stream", 5_000)).toBe(false);
      await expect(quota.reserve(73, "replacement-stream", 1, 5_000))
        .rejects.toThrow("SSE quota is recovering after Redis lease state loss");

      await new Promise((resolve) => setTimeout(resolve, recoveryGraceMs + 50));
      expect(await quota.reserve(73, "replacement-stream", 1, 5_000)).toBe(true);
      await quota.release(73, "replacement-stream");
    } finally {
      await client.flushdb().catch(() => {});
      client.disconnect();
    }
  }, 10_000);

  it("keeps admissions closed through a temporary Redis outage while the recovery guard is active", async () => {
    const redisUrl = new URL(configuredRedisUrl!);
    redisUrl.pathname = "/10";
    const client = new Redis(redisUrl.toString(), { lazyConnect: true, maxRetriesPerRequest: 1 });
    const deploymentId = `quota-recovery-outage-${randomInt(1_000_000_000)}`;
    const epoch = `epoch-${randomInt(1_000_000_000)}`;
    const recoveryGraceMs = 700;
    let redisAvailable = true;
    const quota = createSseQuotaCommands({
      eval: (script, numberOfKeys, ...args) => {
        if (!redisAvailable) return Promise.reject(new Error("Redis temporarily unavailable"));
        return client.eval(script, numberOfKeys, ...args);
      },
    }, deploymentId, epoch, () => {}, recoveryGraceMs);
    const fanout = createSseFanout({
      origin: 107,
      enabled: true,
      initialize: async (): Promise<SseFanoutPublisher> => ({
        publish: async () => 0,
        reserveUserConnection: (userId, leaseId, maximum, leaseMs) => quota.reserve(userId, leaseId, maximum, leaseMs),
      }),
      deliverLocal: () => {},
    });

    try {
      await client.connect();
      const keys = sseQuotaDeploymentKeys(deploymentId);
      await client.set(keys.epoch, epoch);
      await fanout.start();

      await client.flushdb();
      await expect(fanout.reserveUserConnection(75, "during-recovery", 1, 5_000)).resolves.toBe("unavailable");

      redisAvailable = false;
      await expect(fanout.reserveUserConnection(75, "during-outage", 1, 5_000)).resolves.toBe("unavailable");
      await new Promise((resolve) => setTimeout(resolve, 100));
      redisAvailable = true;

      await expect(fanout.reserveUserConnection(75, "after-outage", 1, 5_000)).resolves.toBe("unavailable");
      await new Promise((resolve) => setTimeout(resolve, recoveryGraceMs));
      await expect(fanout.reserveUserConnection(75, "after-recovery", 1, 5_000)).resolves.toBe(true);
      await fanout.releaseUserConnection(75, "after-recovery");
    } finally {
      await fanout.close();
      await client.flushdb().catch(() => {});
      client.disconnect();
    }
  }, 10_000);

  it("reinstates the recovery guard when a server starts after Redis lost its lease epoch", async () => {
    const redisUrl = new URL(configuredRedisUrl!);
    redisUrl.pathname = "/11";
    const client = new Redis(redisUrl.toString(), { lazyConnect: true, maxRetriesPerRequest: 1 });
    const deploymentId = `quota-startup-recovery-${randomInt(1_000_000_000)}`;
    const recoveryGraceMs = 200;
    const previousDatabaseUrl = process.env.DATABASE_URL;

    try {
      process.env.DATABASE_URL = testDbDsn(process.env.FORGE_TEST_DB ?? "forge_test");
      await client.connect();
      const epoch = await initializeSseQuotaEpoch(client, deploymentId, recoveryGraceMs);
      const quota = createSseQuotaCommands(client, deploymentId, epoch, () => {}, recoveryGraceMs);
      expect(await quota.reserve(74, "before-restart", 1, 5_000)).toBe(true);

      await client.flushdb();
      expect(await initializeSseQuotaEpoch(client, deploymentId, recoveryGraceMs)).toBe(epoch);
      await expect(quota.reserve(74, "after-restart", 1, 5_000))
        .rejects.toThrow("SSE quota is recovering after Redis lease state loss");

      await new Promise((resolve) => setTimeout(resolve, recoveryGraceMs + 50));
      expect(await quota.reserve(74, "after-restart", 1, 5_000)).toBe(true);
      await quota.release(74, "after-restart");
    } finally {
      if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = previousDatabaseUrl;
      await client.flushdb().catch(() => {});
      client.disconnect();
    }
  }, 45_000);

  it("keeps admission closed and reuses the durable epoch after a partial Redis recovery failure", async () => {
    const redisUrl = new URL(configuredRedisUrl!);
    redisUrl.pathname = "/15";
    const client = new Redis(redisUrl.toString(), { lazyConnect: true, maxRetriesPerRequest: 1 });
    const deploymentId = `quota-partial-recovery-${randomInt(1_000_000_000)}`;
    const keys = sseQuotaDeploymentKeys(deploymentId);
    const recoveryGraceMs = 5_000;
    const previousDatabaseUrl = process.env.DATABASE_URL;
    let database: (typeof import("@forge/db"))["db"] | undefined;

    try {
      process.env.DATABASE_URL = testDbDsn(process.env.FORGE_TEST_DB ?? "forge_test");
      await client.connect();
      const epoch = await initializeSseQuotaEpoch(client, deploymentId, recoveryGraceMs);
      await client.flushdb();

      let failEpochWrite = true;
      const partialRedis: SseQuotaEpochRedisClient = {
        eval: (script, numberOfKeys, ...args) => client.eval(script, numberOfKeys, ...args),
        get: (key) => client.get(key),
        scan: (cursor, matchToken, pattern, countToken, count) => client.scan(cursor, matchToken, pattern, countToken, count),
        set: async (key, value, expirationMode?, milliseconds?, condition?) => {
          if (key === keys.epoch && failEpochWrite) {
            failEpochWrite = false;
            throw new Error("injected Redis epoch write failure");
          }
          if (expirationMode) return client.set(key, value, expirationMode, milliseconds!, condition!);
          return client.set(key, value);
        },
      };

      await expect(initializeSseQuotaEpoch(partialRedis, deploymentId, recoveryGraceMs))
        .rejects.toThrow("injected Redis epoch write failure");
      expect(await client.get(keys.recovery)).toBe("1");
      expect(await client.get(keys.epoch)).toBeNull();

      const { db, sseRedisEpochs } = await import("@forge/db");
      const { eq } = await import("drizzle-orm");
      database = db;
      const rowsAfterFailure = await db.select({ epoch: sseRedisEpochs.epoch })
        .from(sseRedisEpochs)
        .where(eq(sseRedisEpochs.deploymentId, deploymentId));
      expect(rowsAfterFailure).toEqual([{ epoch }]);

      await expect(initializeSseQuotaEpoch(client, deploymentId, recoveryGraceMs)).resolves.toBe(epoch);
      expect(await client.get(keys.epoch)).toBe(epoch);
      expect(await client.get(keys.recovery)).toBe("1");
      const rowsAfterRetry = await db.select({ epoch: sseRedisEpochs.epoch })
        .from(sseRedisEpochs)
        .where(eq(sseRedisEpochs.deploymentId, deploymentId));
      expect(rowsAfterRetry).toEqual([{ epoch }]);

      const quota = createSseQuotaCommands(client, deploymentId, epoch, () => {}, recoveryGraceMs);
      await expect(quota.reserve(76, "after-partial-recovery", 1, 5_000))
        .rejects.toThrow("SSE quota is recovering after Redis lease state loss");
    } finally {
      if (database) {
        const { sseRedisEpochs } = await import("@forge/db");
        const { eq } = await import("drizzle-orm");
        await database.delete(sseRedisEpochs).where(eq(sseRedisEpochs.deploymentId, deploymentId));
      }
      if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = previousDatabaseUrl;
      await client.flushdb().catch(() => {});
      client.disconnect();
    }
  }, 15_000);

  it("initializes one durable epoch when replicas start concurrently", async () => {
    const redisUrl = new URL(configuredRedisUrl!);
    redisUrl.pathname = "/13";
    const firstClient = new Redis(redisUrl.toString(), { lazyConnect: true, maxRetriesPerRequest: 1 });
    const secondClient = new Redis(redisUrl.toString(), { lazyConnect: true, maxRetriesPerRequest: 1 });
    const deploymentId = `quota-concurrent-start-${randomInt(1_000_000_000)}`;
    const keys = sseQuotaDeploymentKeys(deploymentId);
    const previousDatabaseUrl = process.env.DATABASE_URL;
    let database: (typeof import("@forge/db"))["db"] | undefined;

    try {
      process.env.DATABASE_URL = testDbDsn(process.env.FORGE_TEST_DB ?? "forge_test");
      await Promise.all([firstClient.connect(), secondClient.connect()]);

      const epochs = await Promise.all([
        initializeSseQuotaEpoch(firstClient, deploymentId, SSE_QUOTA_LEASE_MS),
        initializeSseQuotaEpoch(secondClient, deploymentId, SSE_QUOTA_LEASE_MS),
      ]);

      expect(epochs[0]).toBe(epochs[1]);
      expect(await firstClient.get(keys.epoch)).toBe(epochs[0]);
      expect(await firstClient.get(keys.recovery)).toBeNull();

      const { db, sseRedisEpochs } = await import("@forge/db");
      const { eq } = await import("drizzle-orm");
      database = db;
      const rows = await db.select({ epoch: sseRedisEpochs.epoch })
        .from(sseRedisEpochs)
        .where(eq(sseRedisEpochs.deploymentId, deploymentId));
      expect(rows).toEqual([{ epoch: epochs[0] }]);
    } finally {
      if (database) {
        const { sseRedisEpochs } = await import("@forge/db");
        const { eq } = await import("drizzle-orm");
        await database.delete(sseRedisEpochs).where(eq(sseRedisEpochs.deploymentId, deploymentId));
      }
      await Promise.all([firstClient.del(keys.epoch, keys.recovery), secondClient.quit()]);
      firstClient.disconnect();
      if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = previousDatabaseUrl;
    }
  }, 15_000);
});
