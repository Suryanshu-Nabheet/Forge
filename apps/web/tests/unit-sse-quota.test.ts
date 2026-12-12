import { randomInt } from "node:crypto";
import Redis from "ioredis";
import { describe, expect, it } from "vitest";
import { createSseQuotaCommands } from "../src/server/sse-quota";

const configuredRedisUrl = process.env.FORGE_TEST_REDIS_URL;

describe.skipIf(!configuredRedisUrl)("Redis SSE quota leases", () => {
  it("enforces one user limit across independent clients, releases slots, and reaps expired leases", async () => {
    const redisUrl = new URL(configuredRedisUrl!);
    redisUrl.pathname = "/14";
    const firstClient = new Redis(redisUrl.toString(), { lazyConnect: true, maxRetriesPerRequest: 1 });
    const secondClient = new Redis(redisUrl.toString(), { lazyConnect: true, maxRetriesPerRequest: 1 });
    const firstQuota = createSseQuotaCommands(firstClient);
    const secondQuota = createSseQuotaCommands(secondClient);
    const firstUserId = Date.now() + randomInt(1_000_000);
    const expiryUserId = firstUserId + 1;

    try {
      await Promise.all([firstClient.connect(), secondClient.connect()]);
      expect(await firstQuota.reserve(firstUserId, "replica-a-one", 2, 10_000)).toBe(true);
      expect(await secondQuota.reserve(firstUserId, "replica-b-two", 2, 10_000)).toBe(true);
      expect(await firstQuota.reserve(firstUserId, "replica-a-three", 2, 10_000)).toBe(false);
      expect(await secondQuota.renew(firstUserId, "replica-b-two", 10_000)).toBe(true);

      await firstQuota.release(firstUserId, "replica-a-one");
      expect(await secondQuota.reserve(firstUserId, "replica-a-three", 2, 10_000)).toBe(true);

      const expiringQuota = createSseQuotaCommands(firstClient);
      const checkingQuota = createSseQuotaCommands(secondClient);
      expect(await expiringQuota.reserve(expiryUserId, "expired-lease", 1, 50)).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(await checkingQuota.reserve(expiryUserId, "replacement-lease", 1, 50)).toBe(true);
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
