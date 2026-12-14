import { describe, expect, it } from "vitest";
import {
  createSseMetrics,
  isMetricsAuthorized,
  isSameOriginTelemetryRequest,
  parseRepositoryNavigationFallback,
} from "../src/server/sse-metrics";

describe("SSE metrics", () => {
  it("renders fixed low-cardinality counters", () => {
    const metrics = createSseMetrics();
    metrics.redisInitialization("success");
    metrics.redisInitialization("failure");
    metrics.quotaDenied();
    metrics.leaseRenewalFailed();
    metrics.expiredLeasesRecovered(3);
    metrics.expiredLeasesRecovered(-1);
    metrics.repositoryNavigationFallback("route_not_committed");
    metrics.repositoryNavigationFallback("content_not_rendered");

    const rendered = metrics.renderPrometheus();
    expect(rendered).toContain('forge_redis_sse_initialization_total{outcome="success"} 1');
    expect(rendered).toContain('forge_redis_sse_initialization_total{outcome="failure"} 1');
    expect(rendered).toContain("forge_sse_quota_denials_total 1");
    expect(rendered).toContain("forge_sse_lease_renewal_failures_total 1");
    expect(rendered).toContain("forge_sse_expired_leases_recovered_total 3");
    expect(rendered).toContain('forge_repo_navigation_fallback_total{reason="route_not_committed"} 1');
    expect(rendered).toContain('forge_repo_navigation_fallback_total{reason="content_not_rendered"} 1');
    expect(rendered).not.toMatch(/\{[^}]*\b(?:user_id|channel|repository|deployment_id)=/i);
  });

  it("accepts only fixed, identifier-free navigation fallback events", () => {
    expect(parseRepositoryNavigationFallback('{"reason":"route_not_committed"}')).toBe("route_not_committed");
    expect(parseRepositoryNavigationFallback('{"reason":"content_not_rendered"}')).toBe("content_not_rendered");
    expect(parseRepositoryNavigationFallback('{"reason":"/acme/private-repo"}')).toBeNull();
    expect(parseRepositoryNavigationFallback('{"reason":"route_not_committed","repo":"private-repo"}')).toBeNull();
    expect(parseRepositoryNavigationFallback("x".repeat(129))).toBeNull();
  });

  it("accepts same-origin fallback reports without trusting request values as labels", () => {
    expect(isSameOriginTelemetryRequest({
      origin: "https://forge.example.test",
      host: "internal:3000",
      configuredExternalUrl: "https://forge.example.test/",
      encrypted: false,
    })).toBe(true);
    expect(isSameOriginTelemetryRequest({
      origin: "https://attacker.example.test",
      host: "forge.example.test",
      configuredExternalUrl: "https://forge.example.test",
      encrypted: false,
    })).toBe(false);
    expect(isSameOriginTelemetryRequest({
      origin: undefined,
      host: "forge.example.test",
      configuredExternalUrl: undefined,
      encrypted: false,
    })).toBe(false);
  });

  it("limits metrics scraping to loopback or the configured token", () => {
    expect(isMetricsAuthorized("127.0.0.1", undefined, undefined)).toBe(true);
    expect(isMetricsAuthorized("::ffff:127.0.0.1", undefined, undefined)).toBe(true);
    expect(isMetricsAuthorized("10.0.0.4", undefined, undefined)).toBe(false);
    expect(isMetricsAuthorized("10.0.0.4", "secret", "secret")).toBe(true);
    expect(isMetricsAuthorized("10.0.0.4", "wrong", "secret")).toBe(false);
  });
});
