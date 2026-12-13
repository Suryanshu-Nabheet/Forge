import { createRetryingInitializer, type RetryingInitializerOptions } from "./retrying-initializer";
import { formatSseFrame, parseSseEnvelope, serializeSseEnvelope } from "./sse-envelope";
import { redisDeploymentPrefix } from "@forge/shared";
import type { SseMetrics } from "./sse-metrics";

export function getSseRedisChannels(deploymentId?: string): { events: string; authorizationInvalidation: string } {
  const prefix = redisDeploymentPrefix(deploymentId);
  return { events: `${prefix}sse`, authorizationInvalidation: `${prefix}sse:authz` };
}

export interface SseFanoutPublisher {
  publish(channel: string, message: string): Promise<unknown>;
  invalidateUserAuthorization?(userId: number): Promise<unknown>;
  reserveUserConnection?(userId: number, leaseId: string, maxConnections: number, leaseMs: number): Promise<boolean>;
  renewUserConnection?(userId: number, leaseId: string, leaseMs: number): Promise<boolean>;
  releaseUserConnection?(userId: number, leaseId: string): Promise<void>;
  close?(): Promise<void> | void;
}

export interface SseFanoutOptions {
  origin: number;
  enabled: boolean;
  initialize: (handlers: {
    onMessage: (message: string) => void;
    onAuthorizationInvalidation: (userId: number, source: number) => void;
  }) => Promise<SseFanoutPublisher>;
  deliverLocal: (channel: string, frame: string) => void;
  invalidateLocalAuthorization?: (userId: number) => void;
  retry?: RetryingInitializerOptions;
  deploymentId?: string;
  metrics?: Pick<SseMetrics, "redisInitialization">;
}

/** Local SSE delivery plus validated, optional Redis fanout across replicas. */
export function createSseFanout({ origin, enabled, initialize, deliverLocal, invalidateLocalAuthorization, retry, deploymentId, metrics }: SseFanoutOptions) {
  const redisChannels = getSseRedisChannels(deploymentId);
  const retryBaseDelayMs = retry?.baseDelayMs ?? 1_000;
  const retryMaxDelayMs = Math.max(retryBaseDelayMs, retry?.maxDelayMs ?? 30_000);
  let connection: SseFanoutPublisher | null = null;
  let initialization: Promise<SseFanoutPublisher | null> | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let nextRetryDelayMs = retryBaseDelayMs;
  let closing = false;
  let closeAttempt: Promise<void> | null = null;

  const getPublisher = createRetryingInitializer<SseFanoutPublisher>(async () => {
    try {
      const publisher = await initialize({
        onMessage: (message) => {
          const envelope = parseSseEnvelope(message);
          if (!envelope || envelope.origin === origin) return;
          const frame = formatSseFrame(envelope);
          if (frame) deliverLocal(envelope.channel, frame);
        },
        onAuthorizationInvalidation: (userId, source) => {
          if (Number.isSafeInteger(userId) && userId > 0 && source !== origin) invalidateLocalAuthorization?.(userId);
        },
      });
      metrics?.redisInitialization("success");
      return publisher;
    } catch (error) {
      metrics?.redisInitialization("failure");
      throw error;
    }
  }, retry);

  function getActivePublisher(): Promise<SseFanoutPublisher | null> {
    if (closing || !enabled) return Promise.resolve(null);
    if (!initialization) {
      initialization = getPublisher().then((publisher) => {
        if (publisher) connection = publisher;
        return publisher;
      }).finally(() => {
        initialization = null;
      });
    }
    return initialization;
  }

  function scheduleRetry(): void {
    if (!enabled || closing || retryTimer) return;
    const delayMs = nextRetryDelayMs;
    nextRetryDelayMs = Math.min(delayMs * 2, retryMaxDelayMs);
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void ensurePublisher();
    }, delayMs);
    retryTimer.unref?.();
  }

  async function ensurePublisher(): Promise<SseFanoutPublisher | null> {
    const publisher = await getActivePublisher();
    if (!publisher) {
      scheduleRetry();
      return null;
    }
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = null;
    nextRetryDelayMs = retryBaseDelayMs;
    return publisher;
  }

  return {
    async start(): Promise<boolean> {
      return (await ensurePublisher()) !== null;
    },

    publish(channel: string, event: string, data: unknown): void {
      const serialized = serializeSseEnvelope({ origin, channel, event, data });
      if (!serialized) return;
      deliverLocal(channel, serialized.frame);
      if (!enabled) return;
      void ensurePublisher().then((publisher) => {
        if (!publisher) return;
        void publisher.publish(redisChannels.events, serialized.message).catch(() => {});
      });
    },

    async invalidateUserAuthorization(userId: number): Promise<void> {
      if (!Number.isSafeInteger(userId) || userId <= 0) return;
      invalidateLocalAuthorization?.(userId);
      if (!enabled || closing) return;
      const active = connection ?? await ensurePublisher();
      if (!active?.invalidateUserAuthorization) return;
      await active.invalidateUserAuthorization(userId).catch(() => {});
    },

    async reserveUserConnection(userId: number, leaseId: string, maxConnections: number, leaseMs: number): Promise<boolean | null | "unavailable"> {
      if (!enabled || closing) return null;
      const active = connection ?? await ensurePublisher();
      if (!active) return "unavailable";
      if (!active.reserveUserConnection) return null;
      try {
        return await active.reserveUserConnection(userId, leaseId, maxConnections, leaseMs);
      } catch {
        return "unavailable";
      }
    },

    async renewUserConnection(userId: number, leaseId: string, leaseMs: number): Promise<boolean | null> {
      const active = connection;
      if (!enabled) return null;
      if (!active?.renewUserConnection) return false;
      try {
        return await active.renewUserConnection(userId, leaseId, leaseMs);
      } catch {
        return false;
      }
    },

    async releaseUserConnection(userId: number, leaseId: string): Promise<void> {
      const active = connection;
      if (!active?.releaseUserConnection) return;
      await active.releaseUserConnection(userId, leaseId).catch(() => {});
    },

    close(): Promise<void> {
      closing = true;
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = null;
      if (closeAttempt) return closeAttempt;
      closeAttempt = (async () => {
        if (initialization) await initialization.catch(() => null);
        const active = connection;
        connection = null;
        await active?.close?.();
      })();
      return closeAttempt;
    },
  };
}
