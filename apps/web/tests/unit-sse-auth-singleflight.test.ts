import { describe, expect, it, vi } from "vitest";
import { createSseAuthSingleFlight } from "../src/server/sse-auth-singleflight";

describe("SSE authorization single-flight", () => {
  it("shares overlapping checks for the same key and removes settled work", async () => {
    const run = createSseAuthSingleFlight<number>();
    let resolveCheck!: (value: number) => void;
    const check = vi.fn(() => new Promise<number>((resolve) => { resolveCheck = resolve; }));

    const first = run("session:channel", check);
    const second = run("session:channel", check);
    expect(check).toHaveBeenCalledTimes(0);
    await Promise.resolve();
    expect(check).toHaveBeenCalledTimes(1);
    resolveCheck(7);
    await expect(Promise.all([first, second])).resolves.toEqual([7, 7]);

    await expect(run("session:channel", async () => 8)).resolves.toBe(8);
  });

  it("does not retain failures and bypasses coalescing at its key bound", async () => {
    const run = createSseAuthSingleFlight<number>(1);
    const releaseFailure = Promise.reject(new Error("database unavailable"));
    await expect(run("first", () => releaseFailure)).rejects.toThrow("database unavailable");
    await expect(run("first", async () => 2)).resolves.toBe(2);

    let resolveFirst!: (value: number) => void;
    const pending = run("first", () => new Promise<number>((resolve) => { resolveFirst = resolve; }));
    await Promise.resolve();
    const overflowCheck = vi.fn(async () => 3);
    await expect(run("second", overflowCheck)).resolves.toBe(3);
    expect(overflowCheck).toHaveBeenCalledTimes(1);
    resolveFirst(4);
    await expect(pending).resolves.toBe(4);
  });
});
