import { createRetryingInitializer, type RetryingInitializerOptions } from "./retrying-initializer";
import { formatSseFrame, parseSseEnvelope, serializeSseEnvelope } from "./sse-envelope";

export interface SseFanoutPublisher {
  publish(channel: string, message: string): Promise<unknown>;
  close?(): Promise<void> | void;
}

export interface SseFanoutOptions {
  origin: number;
  enabled: boolean;
  initialize: (onMessage: (message: string) => void) => Promise<SseFanoutPublisher>;
  deliverLocal: (channel: string, frame: string) => void;
  retry?: RetryingInitializerOptions;
}

/** Local SSE delivery plus validated, optional Redis fanout across replicas. */
export function createSseFanout({ origin, enabled, initialize, deliverLocal, retry }: SseFanoutOptions) {
  const retryBaseDelayMs = retry?.baseDelayMs ?? 1_000;
  const retryMaxDelayMs = Math.max(retryBaseDelayMs, retry?.maxDelayMs ?? 30_000);
  let connection: SseFanoutPublisher | null = null;
  let initialization: Promise<SseFanoutPublisher | null> | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let nextRetryDelayMs = retryBaseDelayMs;
  let closing = false;
  let closeAttempt: Promise<void> | null = null;

  const getPublisher = createRetryingInitializer<SseFanoutPublisher>(async () => initialize((message) => {
    const envelope = parseSseEnvelope(message);
    if (!envelope || envelope.origin === origin) return;
    const frame = formatSseFrame(envelope);
    if (frame) deliverLocal(envelope.channel, frame);
  }), retry);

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
        void publisher.publish("forge:sse", serialized.message).catch(() => {});
      });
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
