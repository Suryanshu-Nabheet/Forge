import { describe, expect, it } from "vitest";
import { startPreviewProxyWithRetry } from "../../../packages/sandbox/src/docker";

function portCollision(): Error {
  return new Error("RootlessKit PortManager.AddPort(): listen tcp 127.0.0.1:32000: bind: address already in use");
}

describe("Docker preview proxy bind retry", () => {
  it("removes the failed proxy and retries a transient rootless port collision", async () => {
    let starts = 0;
    let removals = 0;
    const retries: Array<[number, number]> = [];

    await startPreviewProxyWithRetry(
      async () => {
        starts++;
        if (starts === 1) throw portCollision();
      },
      async () => { removals++; },
      (nextAttempt, maxAttempts) => retries.push([nextAttempt, maxAttempts]),
    );

    expect(starts).toBe(2);
    expect(removals).toBe(1);
    expect(retries).toEqual([[2, 3]]);
  });

  it("continues if cleanup of a failed container also fails", async () => {
    let starts = 0;

    await startPreviewProxyWithRetry(
      async () => {
        starts++;
        if (starts === 1) throw portCollision();
      },
      async () => { throw new Error("container was already removed"); },
      () => {},
    );

    expect(starts).toBe(2);
  });

  it("does not retry unrelated Docker errors", async () => {
    const failure = new Error("Docker daemon is unavailable");
    let starts = 0;
    let removals = 0;

    await expect(startPreviewProxyWithRetry(
      async () => { starts++; throw failure; },
      async () => { removals++; },
      () => {},
    )).rejects.toBe(failure);

    expect(starts).toBe(1);
    expect(removals).toBe(0);
  });

  it("stops after three consecutive port collisions", async () => {
    const failure = portCollision();
    let starts = 0;
    let removals = 0;
    const retries: Array<[number, number]> = [];

    await expect(startPreviewProxyWithRetry(
      async () => { starts++; throw failure; },
      async () => { removals++; },
      (nextAttempt, maxAttempts) => retries.push([nextAttempt, maxAttempts]),
    )).rejects.toBe(failure);

    expect(starts).toBe(3);
    expect(removals).toBe(2);
    expect(retries).toEqual([[2, 3], [3, 3]]);
  });
});
