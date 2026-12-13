import { describe, expect, it, vi } from "vitest";
import { createSseFanout, getSseRedisChannels, type SseFanoutPublisher } from "../src/server/sse-fanout";
import { createSseMetrics } from "../src/server/sse-metrics";

const testChannels = getSseRedisChannels();

type Subscriber = {
  origin: number;
  onMessage: (message: string) => void;
  onAuthorizationInvalidation: (userId: number, source: number) => void;
};

function createBroker() {
  const subscribers = new Set<Subscriber>();
  const relay = (channel: string, message: string): number => {
    for (const subscriber of subscribers) {
      if (channel === testChannels.events) subscriber.onMessage(message);
      else if (channel === testChannels.authorizationInvalidation && /^([1-9]\d*):([1-9]\d*)$/.test(message)) {
        const [sourceValue, userValue] = message.split(":");
        const source = Number(sourceValue);
        const userId = Number(userValue);
        if (source !== subscriber.origin && Number.isSafeInteger(source) && Number.isSafeInteger(userId)) {
          subscriber.onAuthorizationInvalidation(userId, source);
        }
      }
    }
    return subscribers.size;
  };
  const createReplica = (origin: number, frames: string[], invalidatedUsers: number[] = []) => createSseFanout({
    origin,
    enabled: true,
    deliverLocal: (_channel, frame) => frames.push(frame),
    invalidateLocalAuthorization: (userId) => invalidatedUsers.push(userId),
    initialize: async (handlers): Promise<SseFanoutPublisher> => {
      subscribers.add({ origin, ...handlers });
      return {
        publish: async (channel, message) => relay(channel, message),
        invalidateUserAuthorization: async (userId) => relay(testChannels.authorizationInvalidation, `${origin}:${userId}`),
      };
    },
  });
  return { createReplica };
}

describe("Redis SSE fanout", () => {
  it("isolates pub/sub channels by deployment while keeping a stable default", () => {
    expect(getSseRedisChannels("forge-east")).toEqual({
      events: "forge:forge-east:sse",
      authorizationInvalidation: "forge:forge-east:sse:authz",
    });
    expect(getSseRedisChannels("forge-west").events).not.toBe(getSseRedisChannels("forge-east").events);
    expect(getSseRedisChannels(undefined).events).toBe("forge:default:sse");
  });

  it("publishes events on its deployment-specific Redis channel", async () => {
    const publish = vi.fn(async () => 1);
    const fanout = createSseFanout({
      origin: 777,
      enabled: true,
      deploymentId: "forge-east",
      initialize: async () => ({ publish }),
      deliverLocal: () => {},
    });
    await fanout.start();
    fanout.publish("acme/widget/pr-7", "log", { id: 1 });
    await vi.waitFor(() => expect(publish).toHaveBeenCalled());
    expect(publish.mock.calls[0]?.[0]).toBe("forge:forge-east:sse");
    await fanout.close();
  });

  it("counts successful and failed Redis initializations with fixed labels", async () => {
    const metrics = createSseMetrics();
    const failed = createSseFanout({
      origin: 778,
      enabled: true,
      initialize: async () => { throw new Error("unavailable"); },
      deliverLocal: () => {},
      metrics,
      retry: { baseDelayMs: 60_000, maxDelayMs: 60_000 },
    });
    await expect(failed.start()).resolves.toBe(false);
    await failed.close();

    const connected = createSseFanout({
      origin: 779,
      enabled: true,
      initialize: async () => ({ publish: async () => 1 }),
      deliverLocal: () => {},
      metrics,
    });
    await expect(connected.start()).resolves.toBe(true);
    await connected.close();
    expect(metrics.renderPrometheus()).toContain('forge_redis_sse_initialization_total{outcome="success"} 1');
    expect(metrics.renderPrometheus()).toContain('forge_redis_sse_initialization_total{outcome="failure"} 1');
  });

  it("requires a Redis reservation when configured but keeps disabled deployments local", async () => {
    const configured = createSseFanout({
      origin: 100,
      enabled: true,
      initialize: async () => { throw new Error("Redis unavailable"); },
      deliverLocal: () => {},
      retry: { baseDelayMs: 60_000, maxDelayMs: 60_000 },
    });
    const localOnly = createSseFanout({
      origin: 101,
      enabled: false,
      initialize: async () => { throw new Error("must not initialize"); },
      deliverLocal: () => {},
    });

    await expect(configured.reserveUserConnection(1, "lease", 5, 60_000)).resolves.toBe("unavailable");
    await expect(localOnly.reserveUserConnection(1, "lease", 5, 60_000)).resolves.toBeNull();
    await configured.close();
    await localOnly.close();
  });

  it("treats a failed lease renewal as lost so a live stream cannot outlast its reservation", async () => {
    const fanout = createSseFanout({
      origin: 102,
      enabled: true,
      initialize: async () => ({
        publish: async () => 0,
        renewUserConnection: async () => { throw new Error("Redis unavailable"); },
      }),
      deliverLocal: () => {},
    });

    expect(await fanout.start()).toBe(true);
    await expect(fanout.renewUserConnection(1, "lease", 60_000)).resolves.toBe(false);
    await fanout.close();
  });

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

  it("invalidates the user's local and cross-replica streams", async () => {
    const broker = createBroker();
    const replicaAInvalidations: number[] = [];
    const replicaBInvalidations: number[] = [];
    const replicaA = broker.createReplica(111, [], replicaAInvalidations);
    const replicaB = broker.createReplica(222, [], replicaBInvalidations);
    await Promise.all([replicaA.start(), replicaB.start()]);

    await replicaA.invalidateUserAuthorization(73);
    expect(replicaAInvalidations).toEqual([73]);
    expect(replicaBInvalidations).toEqual([73]);

    await replicaA.invalidateUserAuthorization(0);
    expect(replicaAInvalidations).toEqual([73]);
    expect(replicaBInvalidations).toEqual([73]);
    await Promise.all([replicaA.close(), replicaB.close()]);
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

  it("recovers an idle replica with capped background retries and delivers each event once", async () => {
    vi.useFakeTimers();
    try {
      const subscribers = new Set<Subscriber>();
      const relay = async (channel: string, message: string) => {
        for (const subscriber of subscribers) {
          if (channel === testChannels.events) subscriber.onMessage(message);
          else if (channel === testChannels.authorizationInvalidation && /^([1-9]\d*):([1-9]\d*)$/.test(message)) {
            const [sourceValue, userValue] = message.split(":");
            const source = Number(sourceValue);
            const userId = Number(userValue);
            if (source !== subscriber.origin && Number.isSafeInteger(source) && Number.isSafeInteger(userId)) {
              subscriber.onAuthorizationInvalidation(userId, source);
            }
          }
        }
        return subscribers.size;
      };
      const localFrames: string[] = [];
      const remoteFrames: string[] = [];
      let attempts = 0;
      const initialize = vi.fn(async (handlers: Subscriber): Promise<SseFanoutPublisher> => {
        attempts += 1;
        if (attempts < 4) throw new Error("Redis unavailable");
        subscribers.add({ origin: 303, ...handlers });
        return {
          publish: (channel, message) => relay(channel, message),
          invalidateUserAuthorization: (userId) => relay(testChannels.authorizationInvalidation, `303:${userId}`),
        };
      });
      const publisherReplica = createSseFanout({
        origin: 303,
        enabled: true,
        initialize,
        deliverLocal: (_channel, frame) => localFrames.push(frame),
        retry: { baseDelayMs: 100, maxDelayMs: 200 },
      });
      const receiverReplica = createSseFanout({
        origin: 404,
        enabled: true,
        initialize: async (handlers) => {
          subscribers.add({ origin: 404, ...handlers });
          return {
            publish: (channel, message) => relay(channel, message),
            invalidateUserAuthorization: (userId) => relay(testChannels.authorizationInvalidation, `404:${userId}`),
          };
        },
        deliverLocal: (_channel, frame) => remoteFrames.push(frame),
      });

      expect(await publisherReplica.start()).toBe(false);
      expect(await receiverReplica.start()).toBe(true);
      expect(initialize).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(100);
      expect(initialize).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(199);
      expect(initialize).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(initialize).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(199);
      expect(initialize).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(1);
      expect(initialize).toHaveBeenCalledTimes(4);

      publisherReplica.publish("acme/widget/pr-7", "log", { id: 77, message: "recovered" });
      await vi.waitFor(() => expect(remoteFrames).toHaveLength(1));
      expect(localFrames).toEqual(['event: log\ndata: {"id":77,"message":"recovered"}\n\n']);
      expect(remoteFrames).toEqual(localFrames);
      await publisherReplica.close();
      await receiverReplica.close();
    } finally {
      vi.useRealTimers();
    }
  });
});
