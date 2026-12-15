import { describe, expect, it } from "vitest";
import { assertRedisStandalone } from "../src/server/redis-topology";

describe("Redis topology for SSE quota scripts", () => {
  it("allows standalone Redis", () => {
    expect(() => assertRedisStandalone("# Cluster\r\ncluster_enabled:0\r\ncluster_size:0\r\n")).not.toThrow();
  });

  it("rejects Redis Cluster with configuration guidance", () => {
    expect(() => assertRedisStandalone("# Cluster\r\ncluster_enabled:1\r\ncluster_size:3\r\n"))
      .toThrow("Redis Cluster is not supported for Forge SSE leases; configure REDIS_URL to a standalone Redis server");
  });

  it("fails closed when topology cannot be verified", () => {
    expect(() => assertRedisStandalone("# Cluster\r\ncluster_size:0\r\n"))
      .toThrow("Unable to verify Redis topology; allow INFO cluster for REDIS_URL or use a standalone Redis server");
    expect(() => assertRedisStandalone("cluster_enabled:2\r\n"))
      .toThrow("Unable to verify Redis topology; allow INFO cluster for REDIS_URL or use a standalone Redis server");
  });
});
