import { describe, expect, it } from "vitest";
import { createWorkerMetrics, isMetricsAuthorized } from "@forge/jobs/metrics";
import { closeWorkerMetricsServer, startWorkerMetricsServer, workerMetricsServerOptions } from "../../worker/src/metrics-server";

describe("worker metrics", () => {
  it("uses fixed queue and failure labels without including persisted values", () => {
    const metrics = createWorkerMetrics();
    metrics.malformedPersistedJob("pr_review", "payload");
    metrics.malformedPersistedJob('evil"} 1\nforged_metric', "claim_row");
    metrics.expiredJobLease("semantic_index");
    metrics.expiredJobLease("unrecognized-secret-repository");

    const rendered = metrics.renderPrometheus();
    expect(rendered).toContain('forge_worker_malformed_persisted_jobs_total{queue="pr_review",stage="payload"} 1');
    expect(rendered).toContain('forge_worker_malformed_persisted_jobs_total{queue="unknown",stage="claim_row"} 1');
    expect(rendered).toContain('forge_worker_expired_job_leases_total{queue="semantic_index"} 1');
    expect(rendered).toContain('forge_worker_expired_job_leases_total{queue="unknown"} 1');
    expect(rendered).not.toContain("forged_metric");
    expect(rendered).not.toContain("unrecognized-secret-repository");
    expect(rendered).not.toMatch(/\{[^}]*\b(?:job_id|repo_id|payload|user_id)=/i);
  });

  it("restricts remote scrapes to the configured token", () => {
    expect(isMetricsAuthorized("127.0.0.1", undefined, undefined)).toBe(true);
    expect(isMetricsAuthorized("10.0.0.4", undefined, undefined)).toBe(false);
    expect(isMetricsAuthorized("10.0.0.4", "wrong", "secret")).toBe(false);
    expect(isMetricsAuthorized("10.0.0.4", "secret", "secret")).toBe(true);
  });

  it("validates optional standalone-worker metrics listener configuration", () => {
    expect(workerMetricsServerOptions({})).toBeNull();
    expect(workerMetricsServerOptions({ FORGE_WORKER_METRICS_PORT: "0" })).toBeNull();
    expect(workerMetricsServerOptions({ FORGE_WORKER_METRICS_PORT: "9464", FORGE_METRICS_TOKEN: "secret" })).toEqual({
      host: "127.0.0.1",
      port: 9464,
      token: "secret",
    });
    expect(() => workerMetricsServerOptions({ FORGE_WORKER_METRICS_PORT: "70000" })).toThrow("FORGE_WORKER_METRICS_PORT");
  });

  it("serves worker counters with no-store headers and hides other paths", async () => {
    const metrics = createWorkerMetrics();
    metrics.expiredJobLease("preview_build");
    const server = await startWorkerMetricsServer({ host: "127.0.0.1", port: 0, metrics });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("worker metrics server did not bind a TCP port");

    try {
      const response = await fetch(`http://127.0.0.1:${address.port}/metrics`);
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.text()).toContain('forge_worker_expired_job_leases_total{queue="preview_build"} 1');
      expect((await fetch(`http://127.0.0.1:${address.port}/internal`)).status).toBe(404);
    } finally {
      await closeWorkerMetricsServer(server);
    }
  });
});
