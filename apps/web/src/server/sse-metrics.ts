import { timingSafeEqual } from "node:crypto";

export type RedisInitializationOutcome = "success" | "failure";
export type RepositoryNavigationFallbackReason = "route_not_committed" | "content_not_rendered";

export interface SseMetrics {
  redisInitialization(outcome: RedisInitializationOutcome): void;
  quotaDenied(): void;
  leaseRenewalFailed(): void;
  expiredLeasesRecovered(count: number): void;
  repositoryNavigationFallback(reason: RepositoryNavigationFallbackReason): void;
  renderPrometheus(): string;
}

/** Process-local counters with fixed names and bounded labels only. */
export function createSseMetrics(): SseMetrics {
  let initializationSuccesses = 0;
  let initializationFailures = 0;
  let quotaDenials = 0;
  let leaseRenewalFailures = 0;
  let expiredLeaseCount = 0;
  let routeNotCommittedFallbacks = 0;
  let contentNotRenderedFallbacks = 0;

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
    repositoryNavigationFallback(reason) {
      if (reason === "route_not_committed") routeNotCommittedFallbacks++;
      else contentNotRenderedFallbacks++;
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
        "# HELP forge_repo_navigation_fallback_total Repository client navigations recovered with a document load.",
        "# TYPE forge_repo_navigation_fallback_total counter",
        `forge_repo_navigation_fallback_total{reason="route_not_committed"} ${routeNotCommittedFallbacks}`,
        `forge_repo_navigation_fallback_total{reason="content_not_rendered"} ${contentNotRenderedFallbacks}`,
        "",
      ].join("\n");
    },
  };
}

export function parseRepositoryNavigationFallback(body: string): RepositoryNavigationFallbackReason | null {
  if (body.length > 128) return null;
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const fields = Object.keys(value);
  if (fields.length !== 1 || fields[0] !== "reason") return null;
  const reason = (value as { reason?: unknown }).reason;
  return reason === "route_not_committed" || reason === "content_not_rendered" ? reason : null;
}

export function isSameOriginTelemetryRequest(input: {
  origin: string | undefined;
  host: string | undefined;
  configuredExternalUrl: string | undefined;
  encrypted: boolean;
}): boolean {
  if (!input.origin) return false;
  try {
    const expectedOrigin = input.configuredExternalUrl
      ? new URL(input.configuredExternalUrl).origin
      : input.host ? `${input.encrypted ? "https" : "http"}://${input.host}` : null;
    return expectedOrigin !== null && new URL(input.origin).origin === expectedOrigin;
  } catch {
    return false;
  }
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

