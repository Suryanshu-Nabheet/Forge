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
  let connection: SseFanoutPublisher | null = null;
  let initialization: Promise<SseFanoutPublisher | null> | null = null;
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

  return {
    async start(): Promise<boolean> {
      return (await getActivePublisher()) !== null;
    },

    publish(channel: string, event: string, data: unknown): void {
      const serialized = serializeSseEnvelope({ origin, channel, event, data });
      if (!serialized) return;
      deliverLocal(channel, serialized.frame);
      if (!enabled) return;
      void getActivePublisher().then((publisher) => {
        if (!publisher) return;
        void publisher.publish("forge:sse", serialized.message).catch(() => {});
      });
    },

    close(): Promise<void> {
      closing = true;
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
