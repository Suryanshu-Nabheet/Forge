import { describe, expect, it } from "vitest";
import { DOCKER_CONTAINER_CREATE_TIMEOUT_MS, SANDBOX_NODE_IMAGE, startPreviewProxyWithRetry } from "../../../packages/sandbox/src/docker";

function portCollision(): Error {
  return new Error("RootlessKit PortManager.AddPort(): listen tcp 127.0.0.1:32000: bind: address already in use");
}

describe("Docker preview proxy bind retry", () => {
  it("pins sandbox containers to a reviewed immutable Node image digest", () => {
    expect(SANDBOX_NODE_IMAGE).toMatch(/^node:22-alpine@sha256:[a-f0-9]{64}$/);
    expect(SANDBOX_NODE_IMAGE).toBe("node:22-alpine@sha256:2dcba0c1231f6aeb65339ab6c76a46f4c1e5f697de5a48243abdcbf50edbc498");
  });

  it("allows a bounded minute for Docker to create each preview container", () => {
    expect(DOCKER_CONTAINER_CREATE_TIMEOUT_MS).toBe(60_000);
  });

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
