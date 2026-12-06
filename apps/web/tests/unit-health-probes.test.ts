import { describe, expect, it } from "vitest";
import { livenessResponse, readinessResponse } from "../src/server/health";

describe("unauthenticated health probes", () => {
  it("reports a live, non-draining process without caching the response", () => {
    expect(livenessResponse(false)).toEqual({
      status: 200,
      headers: { "Content-Type": "text/plain", "Cache-Control": "no-store" },
      body: "ok",
    });
  });

  it("reports draining from both liveness and readiness probes", async () => {
    expect(livenessResponse(true)).toMatchObject({ status: 503, body: "draining", headers: { "Retry-After": "30" } });
    let checkedDatabase = false;
    const ready = await readinessResponse({
      draining: true,
      pid: 123,
      checkDatabase: async () => { checkedDatabase = true; },
    });
    expect(ready).toMatchObject({
      status: 503,
      headers: { "Retry-After": "30", "Cache-Control": "no-store" },
      body: JSON.stringify({ ok: false, db: false, draining: true }),
    });
    expect(checkedDatabase).toBe(false);
  });

  it("reports database readiness and the process id on success", async () => {
    const ready = await readinessResponse({ draining: false, pid: 321, checkDatabase: async () => {} });
    expect(ready.status).toBe(200);
    expect(ready.headers["Content-Type"]).toBe("application/json");
    expect(JSON.parse(ready.body)).toEqual({ ok: true, db: true, pid: 321 });
  });

  it("hides raw database failures while retaining a safe retry hint and server-side log", async () => {
    const databaseError = new Error("password=secret host=db.internal connection refused");
    let loggedError: unknown;
    const ready = await readinessResponse({
      draining: false,
      pid: 321,
      checkDatabase: async () => { throw databaseError; },
      onFailure: (error) => { loggedError = error; },
    });

    expect(ready.status).toBe(503);
    expect(ready.headers).toMatchObject({ "Retry-After": "5", "Cache-Control": "no-store" });
    expect(JSON.parse(ready.body)).toEqual({ ok: false, db: false, error: "database unavailable" });
    expect(ready.body).not.toContain("secret");
    expect(ready.body).not.toContain("db.internal");
    expect(loggedError).toBe(databaseError);
  });
});
