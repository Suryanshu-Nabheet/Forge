import { describe, expect, it, vi } from "vitest";
import { createRetryingInitializer } from "../src/server/retrying-initializer";

describe("retrying initializer", () => {
  it("shares a startup attempt and recovers after an initial outage", async () => {
    let now = 10_000;
    let calls = 0;
    const initialize = vi.fn(async () => {
      calls += 1;
      if (calls === 1) throw new Error("Redis unavailable");
      return { ready: true };
    });
    const get = createRetryingInitializer(initialize, { baseDelayMs: 100, maxDelayMs: 400, now: () => now });

    const concurrent = await Promise.all([get(), get(), get()]);
    expect(concurrent).toEqual([null, null, null]);
    expect(initialize).toHaveBeenCalledTimes(1);
    expect(await get()).toBeNull();
    expect(initialize).toHaveBeenCalledTimes(1);

    now += 100;
    const ready = await get();
    expect(ready).toEqual({ ready: true });
    expect(initialize).toHaveBeenCalledTimes(2);
    expect(await get()).toBe(ready);
    expect(initialize).toHaveBeenCalledTimes(2);
  });

  it("caps retry delays after repeated failures", async () => {
    let now = 0;
    const initialize = vi.fn(async () => { throw new Error("still unavailable"); });
    const get = createRetryingInitializer(initialize, { baseDelayMs: 100, maxDelayMs: 250, now: () => now });

    await get();
    now = 99;
    await get();
    expect(initialize).toHaveBeenCalledTimes(1);
    now = 100;
    await get();
    expect(initialize).toHaveBeenCalledTimes(2);
    now = 299;
    await get();
    expect(initialize).toHaveBeenCalledTimes(2);
    now = 350;
    await get();
    expect(initialize).toHaveBeenCalledTimes(3);
  });
});
