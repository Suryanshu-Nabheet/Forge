import { timingSafeEqual } from "node:crypto";

export type RedisInitializationOutcome = "success" | "failure";

export interface SseMetrics {
  redisInitialization(outcome: RedisInitializationOutcome): void;
  quotaDenied(): void;
  leaseRenewalFailed(): void;
  expiredLeasesRecovered(count: number): void;
  renderPrometheus(): string;
}

/** Process-local counters with fixed names and bounded labels only. */
export function createSseMetrics(): SseMetrics {
  let initializationSuccesses = 0;
  let initializationFailures = 0;
  let quotaDenials = 0;
  let leaseRenewalFailures = 0;
  let expiredLeaseCount = 0;

  return {
    redisInitialization(outcome) {
      if (outcome === "success") initializationSuccesses++;
      else initializationFailures++;
    },
    quotaDenied() { quotaDenials++; },
    leaseRenewalFailed() { leaseRenewalFailures++; },
    expiredLeasesRecovered(count) {
      if (Number.isSafeInteger(count) && count > 0) expiredLeaseCount += count;
    },
    renderPrometheus() {
      return [
        "# HELP forge_redis_sse_initialization_total Redis SSE subscriber initialization attempts.",
        "# TYPE forge_redis_sse_initialization_total counter",
        `forge_redis_sse_initialization_total{outcome="success"} ${initializationSuccesses}`,
        `forge_redis_sse_initialization_total{outcome="failure"} ${initializationFailures}`,
        "# HELP forge_sse_quota_denials_total Rejected SSE connections due to the shared per-user quota.",
        "# TYPE forge_sse_quota_denials_total counter",
        `forge_sse_quota_denials_total ${quotaDenials}`,
        "# HELP forge_sse_lease_renewal_failures_total Failed shared SSE lease renewals.",
        "# TYPE forge_sse_lease_renewal_failures_total counter",
        `forge_sse_lease_renewal_failures_total ${leaseRenewalFailures}`,
        "# HELP forge_sse_expired_leases_recovered_total Expired SSE leases removed during quota operations.",
        "# TYPE forge_sse_expired_leases_recovered_total counter",
        `forge_sse_expired_leases_recovered_total ${expiredLeaseCount}`,
        "",
      ].join("\n");
    },
  };
}

export function isLoopbackAddress(address: string | undefined): boolean {
  return address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
}

export function isMetricsAuthorized(address: string | undefined, presentedToken: string | undefined, configuredToken: string | undefined): boolean {
  if (isLoopbackAddress(address)) return true;
  if (!configuredToken || !presentedToken) return false;
  const expected = Buffer.from(configuredToken);
  const actual = Buffer.from(presentedToken);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

