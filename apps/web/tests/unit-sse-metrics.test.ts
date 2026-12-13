import { describe, expect, it } from "vitest";
import { createSseMetrics, isMetricsAuthorized } from "../src/server/sse-metrics";

describe("SSE metrics", () => {
  it("renders fixed low-cardinality counters", () => {
    const metrics = createSseMetrics();
    metrics.redisInitialization("success");
    metrics.redisInitialization("failure");
    metrics.quotaDenied();
    metrics.leaseRenewalFailed();
    metrics.expiredLeasesRecovered(3);
    metrics.expiredLeasesRecovered(-1);

    const rendered = metrics.renderPrometheus();
    expect(rendered).toContain('forge_redis_sse_initialization_total{outcome="success"} 1');
    expect(rendered).toContain('forge_redis_sse_initialization_total{outcome="failure"} 1');
    expect(rendered).toContain("forge_sse_quota_denials_total 1");
    expect(rendered).toContain("forge_sse_lease_renewal_failures_total 1");
    expect(rendered).toContain("forge_sse_expired_leases_recovered_total 3");
    expect(rendered).not.toMatch(/\{[^}]*\b(?:user_id|channel|repository|deployment_id)=/i);
  });

  it("limits metrics scraping to loopback or the configured token", () => {
    expect(isMetricsAuthorized("127.0.0.1", undefined, undefined)).toBe(true);
    expect(isMetricsAuthorized("::ffff:127.0.0.1", undefined, undefined)).toBe(true);
    expect(isMetricsAuthorized("10.0.0.4", undefined, undefined)).toBe(false);
    expect(isMetricsAuthorized("10.0.0.4", "secret", "secret")).toBe(true);
    expect(isMetricsAuthorized("10.0.0.4", "wrong", "secret")).toBe(false);
  });
});
