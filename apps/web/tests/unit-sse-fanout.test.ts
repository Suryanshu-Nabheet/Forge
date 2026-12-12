import { describe, expect, it, vi } from "vitest";
import { createSseFanout, type SseFanoutPublisher } from "../src/server/sse-fanout";

type Subscriber = (message: string) => void;

function createBroker() {
  const subscribers = new Set<Subscriber>();
  const publish = async (message: string): Promise<number> => {
    for (const subscriber of subscribers) subscriber(message);
    return subscribers.size;
  };
  const createReplica = (origin: number, frames: string[]) => createSseFanout({
    origin,
    enabled: true,
    deliverLocal: (_channel, frame) => frames.push(frame),
    initialize: async (onMessage): Promise<SseFanoutPublisher> => {
      subscribers.add(onMessage);
      return { publish: (_channel, message) => publish(message) };
    },
  });
  return { createReplica };
}

describe("Redis SSE fanout", () => {
  it("delivers one local frame and one remote frame without echoing a replica's own publication", async () => {
    const broker = createBroker();
    const replicaAFrames: string[] = [];
    const replicaBFrames: string[] = [];
    const replicaA = broker.createReplica(101, replicaAFrames);
    const replicaB = broker.createReplica(202, replicaBFrames);
    expect(await replicaA.start()).toBe(true);
    expect(await replicaB.start()).toBe(true);

    replicaA.publish("acme/widget/pr-7", "log", { id: 4001, message: "build finished" });
    await vi.waitFor(() => expect(replicaBFrames).toHaveLength(1), { timeout: 1_000 });

    expect(replicaAFrames).toEqual(['event: log\ndata: {"id":4001,"message":"build finished"}\n\n']);
    expect(replicaBFrames).toEqual(replicaAFrames);
  });

  it("does not forward malformed envelopes or invalid channels", async () => {
    const broker = createBroker();
    const replicaAFrames: string[] = [];
    const replicaBFrames: string[] = [];
    const replicaA = broker.createReplica(101, replicaAFrames);
    const replicaB = broker.createReplica(202, replicaBFrames);
    await Promise.all([replicaA.start(), replicaB.start()]);

    replicaA.publish("not-a-channel", "log", { id: 1 });
    expect(replicaAFrames).toEqual([]);
    expect(replicaBFrames).toEqual([]);
  });

  it("closes an in-flight Redis connection once and prevents post-shutdown initialization", async () => {
    let finishInitialization!: (publisher: SseFanoutPublisher) => void;
    const closeConnection = vi.fn();
    const initialize = vi.fn(() => new Promise<SseFanoutPublisher>((resolve) => {
      finishInitialization = resolve;
    }));
    const frames: string[] = [];
    const fanout = createSseFanout({
      origin: 303,
      enabled: true,
      initialize,
      deliverLocal: (_channel, frame) => frames.push(frame),
    });

    const starting = fanout.start();
    const closing = fanout.close();
    finishInitialization({ publish: vi.fn(async () => 0), close: closeConnection });

    await expect(starting).resolves.toBe(true);
    await Promise.all([closing, fanout.close()]);
    expect(closeConnection).toHaveBeenCalledOnce();

    expect(await fanout.start()).toBe(false);
    fanout.publish("acme/widget/pr-7", "log", { id: 9 });
    expect(frames).toEqual(['event: log\ndata: {"id":9}\n\n']);
    expect(initialize).toHaveBeenCalledOnce();
  });
});
