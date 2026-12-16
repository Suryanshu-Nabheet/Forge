import { describe, expect, it, vi } from "vitest";
import { createConcurrencyGate } from "@forge/jobs/provider-gate";

describe("AI provider concurrency gate", () => {
  it("keeps provider work within the configured limit and admits queued work in FIFO order", async () => {
    const runWithLimit = createConcurrencyGate(2);
    const releases: Array<() => void> = [];
    const order: number[] = [];
    let active = 0;
    let maxActive = 0;
    const work = (id: number) => runWithLimit(async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      order.push(id);
      await new Promise<void>((resolve) => releases.push(resolve));
      active--;
    });

    const tasks = [work(1), work(2), work(3), work(4)];
    await Promise.resolve();
    expect(order).toEqual([1, 2]);
    expect(maxActive).toBe(2);

    releases.shift()?.();
    await vi.waitFor(() => expect(order).toEqual([1, 2, 3]));
    releases.shift()?.();
    await vi.waitFor(() => expect(order).toEqual([1, 2, 3, 4]));
    releases.splice(0).forEach((release) => release());
    await Promise.all(tasks);
    expect(maxActive).toBe(2);
  });

  it("releases a slot when provider work rejects", async () => {
    const runWithLimit = createConcurrencyGate(1);
    await expect(runWithLimit(async () => { throw new Error("provider failed"); })).rejects.toThrow("provider failed");
    await expect(runWithLimit(async () => "available")).resolves.toBe("available");
  });

  it("cancels active and queued work without leaking a provider slot", async () => {
    const runWithLimit = createConcurrencyGate(1);
    const activeController = new AbortController();
    const queuedController = new AbortController();
    const calls: string[] = [];
    const active = runWithLimit(() => new Promise<never>((_resolve, reject) => {
      activeController.signal.addEventListener("abort", () => reject(activeController.signal.reason), { once: true });
    }), { signal: activeController.signal });
    const queued = runWithLimit(async () => {
      calls.push("queued");
    }, { signal: queuedController.signal });

    queuedController.abort();
    await expect(queued).rejects.toMatchObject({ name: "AbortError" });
    activeController.abort();
    await expect(active).rejects.toMatchObject({ name: "AbortError" });
    await expect(runWithLimit(async () => {
      calls.push("retry");
    })).resolves.toBeUndefined();
    expect(calls).toEqual(["retry"]);
  });

  it("rejects invalid concurrency limits", () => {
    expect(() => createConcurrencyGate(0)).toThrow(RangeError);
    expect(() => createConcurrencyGate(1.5)).toThrow(RangeError);
  });
});
