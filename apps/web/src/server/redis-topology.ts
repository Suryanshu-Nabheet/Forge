/** Require a single-node Redis topology for SSE's atomic multi-key lease scripts. */
export function assertRedisStandalone(info: string): void {
  const enabled = /^cluster_enabled:([01])\s*$/m.exec(info)?.[1];
  if (enabled === "1") {
    throw new Error("Redis Cluster is not supported for Forge SSE leases; configure REDIS_URL to a standalone Redis server");
  }
  if (enabled !== "0") {
    throw new Error("Unable to verify Redis topology; allow INFO cluster for REDIS_URL or use a standalone Redis server");
  }
}
