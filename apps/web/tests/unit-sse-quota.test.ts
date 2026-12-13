import { randomInt } from "node:crypto";
import Redis from "ioredis";
import { describe, expect, it, vi } from "vitest";
import { createSseQuotaCommands } from "../src/server/sse-quota";

const configuredRedisUrl = process.env.FORGE_TEST_REDIS_URL;

describe("SSE Redis deployment isolation", () => {
  it("uses independent lease keys for separate deployments sharing one Redis client", async () => {
    const evalMock = vi.fn(async () => 1);
    const redis = { eval: evalMock };
    const first = createSseQuotaCommands(redis, "forge-east");
    const second = createSseQuotaCommands(redis, "forge-west");

    await first.reserve(42, "lease-a", 1, 60_000);
    await second.reserve(42, "lease-b", 1, 60_000);

    expect(evalMock.mock.calls[0]?.[2]).toBe("forge:forge-east:sse:connections:42");
    expect(evalMock.mock.calls[1]?.[2]).toBe("forge:forge-west:sse:connections:42");
  });
});

describe.skipIf(!configuredRedisUrl)("Redis SSE quota leases", () => {
  it("enforces one user limit across independent clients, releases slots, and reaps expired leases", async () => {
    const redisUrl = new URL(configuredRedisUrl!);
    redisUrl.pathname = "/14";
    const firstClient = new Redis(redisUrl.toString(), { lazyConnect: true, maxRetriesPerRequest: 1 });
    const secondClient = new Redis(redisUrl.toString(), { lazyConnect: true, maxRetriesPerRequest: 1 });
    const firstQuota = createSseQuotaCommands(firstClient, "quota-test-a");
    const secondQuota = createSseQuotaCommands(secondClient, "quota-test-a");
    const firstUserId = Date.now() + randomInt(1_000_000);
    const expiryUserId = firstUserId + 1;

    try {
      await Promise.all([firstClient.connect(), secondClient.connect()]);
      expect(await firstQuota.reserve(firstUserId, "replica-a-one", 2, 10_000)).toBe(true);
      expect(await secondQuota.reserve(firstUserId, "replica-b-two", 2, 10_000)).toBe(true);
      expect(await firstQuota.reserve(firstUserId, "replica-a-three", 2, 10_000)).toBe(false);
      expect(await secondQuota.renew(firstUserId, "replica-b-two", 10_000)).toBe(true);

      const isolatedQuota = createSseQuotaCommands(secondClient, "quota-test-b");
      expect(await isolatedQuota.reserve(firstUserId, "other-deployment", 1, 10_000)).toBe(true);
      await isolatedQuota.release(firstUserId, "other-deployment");

      await firstQuota.release(firstUserId, "replica-a-one");
      expect(await secondQuota.reserve(firstUserId, "replica-a-three", 2, 10_000)).toBe(true);

      const expiredCounts: number[] = [];
      const expiringQuota = createSseQuotaCommands(firstClient, "quota-test-a", (count) => expiredCounts.push(count));
      const checkingQuota = createSseQuotaCommands(secondClient, "quota-test-a", (count) => expiredCounts.push(count));
      expect(await expiringQuota.reserve(expiryUserId, "expired-lease", 1, 50)).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(await checkingQuota.reserve(expiryUserId, "replacement-lease", 1, 50)).toBe(true);
      expect(expiredCounts.reduce((total, count) => total + count, 0)).toBe(1);
      await checkingQuota.release(expiryUserId, "replacement-lease");
    } finally {
      await Promise.all([
        firstQuota.release(firstUserId, "replica-a-one"),
        firstQuota.release(firstUserId, "replica-b-two"),
        firstQuota.release(firstUserId, "replica-a-three"),
        firstQuota.release(expiryUserId, "expired-lease"),
        firstQuota.release(expiryUserId, "replacement-lease"),
      ]).catch(() => {});
      firstClient.disconnect();
      secondClient.disconnect();
    }
  });
});
