import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SseClientRegistry, type SseWritable } from "../src/server/sse-clients";

class FakeSseResponse extends EventEmitter implements SseWritable {
  readonly frames: string[] = [];
  readonly results: boolean[] = [];
  destroyed = false;

  write(frame: string): boolean {
    this.frames.push(frame);
    return this.results.shift() ?? true;
  }

  destroy(): void {
    this.destroyed = true;
  }
}

afterEach(() => vi.useRealTimers());

describe("SSE client backpressure", () => {
  it("stops writes to a slow client without delaying healthy clients, then resumes on drain", () => {
    const registry = new SseClientRegistry(1_000);
    const slow = new FakeSseResponse();
    const healthy = new FakeSseResponse();
    slow.results.push(false, true, true);
    registry.add("job-1", slow, 1);
    registry.add("job-1", healthy, 2);

    registry.publish("job-1", "event: log\ndata: first\n\n");
    registry.publish("job-1", "event: log\ndata: queued-second\n\n");
    registry.publish("job-1", "event: log\ndata: queued-third\n\n");
    expect(slow.frames).toHaveLength(1);
    expect(healthy.frames).toHaveLength(3);

    slow.emit("drain");
    expect(slow.frames).toHaveLength(3);
    expect(slow.frames[1]).toContain("queued-second");
    expect(slow.frames[2]).toContain("queued-third");
    expect(healthy.frames).toHaveLength(3);
  });

  it("destroys and unregisters a client that never drains", () => {
    vi.useFakeTimers();
    const registry = new SseClientRegistry(2_000);
    const slow = new FakeSseResponse();
    slow.results.push(false);
    registry.add("job-2", slow, 1);
    registry.publish("job-2", "event: log\ndata: first\n\n");
    registry.publish("job-2", "event: log\ndata: ignored\n\n");
    expect(slow.frames).toHaveLength(1);

    vi.advanceTimersByTime(2_000);
    expect(slow.destroyed).toBe(true);
    registry.publish("job-2", "event: log\ndata: after-close\n\n");
    expect(slow.frames).toHaveLength(1);
  });

  it("disconnects and drops the bounded queue when a client exceeds its byte budget", () => {
    const registry = new SseClientRegistry(1_000, 10);
    const slow = new FakeSseResponse();
    slow.results.push(false);
    registry.add("job-4", slow, 1);
    registry.publish("job-4", "a");
    registry.publish("job-4", "123456");
    expect(slow.destroyed).toBe(false);
    registry.publish("job-4", "12345");
    expect(slow.destroyed).toBe(true);
    expect(slow.frames).toEqual(["a"]);
  });

  it("clears the slow-client deadline when a response closes", () => {
    vi.useFakeTimers();
    const registry = new SseClientRegistry(2_000);
    const slow = new FakeSseResponse();
    slow.results.push(false);
    registry.add("job-3", slow, 1);
    registry.publish("job-3", "event: log\ndata: first\n\n");
    slow.emit("close");
    vi.advanceTimersByTime(2_000);
    expect(slow.destroyed).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("caps connections per user and releases the slot when a response closes", () => {
    const registry = new SseClientRegistry(1_000, 256 * 1024, 2);
    const first = new FakeSseResponse();
    const second = new FakeSseResponse();
    const excess = new FakeSseResponse();
    const anotherUser = new FakeSseResponse();

    expect(registry.add("job-1", first, 7)).toBeTypeOf("function");
    expect(registry.add("job-2", second, 7)).toBeTypeOf("function");
    expect(registry.add("pr-activity", excess, 7)).toBeNull();
    expect(registry.add("pr-activity", anotherUser, 8)).toBeTypeOf("function");

    first.emit("close");
    const afterClose = new FakeSseResponse();
    expect(registry.add("pr-activity", afterClose, 7)).toBeTypeOf("function");
  });

  it("closes every active stream for one user and leaves other users connected", () => {
    const registry = new SseClientRegistry();
    const revokedOne = new FakeSseResponse();
    const revokedTwo = new FakeSseResponse();
    const unaffected = new FakeSseResponse();
    registry.add("job-1", revokedOne, 17);
    registry.add("pr-activity", revokedTwo, 17);
    registry.add("pr-activity", unaffected, 18);

    registry.closeUser(17);
    expect(revokedOne.destroyed).toBe(true);
    expect(revokedTwo.destroyed).toBe(true);
    expect(unaffected.destroyed).toBe(false);
    expect(registry.add("job-2", new FakeSseResponse(), 17)).toBeTypeOf("function");
  });
});
