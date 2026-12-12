import { createRetryingInitializer, type RetryingInitializerOptions } from "./retrying-initializer";
import { formatSseFrame, parseSseEnvelope, serializeSseEnvelope } from "./sse-envelope";

export interface SseFanoutPublisher {
  publish(channel: string, message: string): Promise<unknown>;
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
  const getPublisher = createRetryingInitializer<SseFanoutPublisher>(async () => initialize((message) => {
    const envelope = parseSseEnvelope(message);
    if (!envelope || envelope.origin === origin) return;
    const frame = formatSseFrame(envelope);
    if (frame) deliverLocal(envelope.channel, frame);
  }), retry);

  return {
    async start(): Promise<boolean> {
      if (!enabled) return false;
      return (await getPublisher()) !== null;
    },

    publish(channel: string, event: string, data: unknown): void {
      const serialized = serializeSseEnvelope({ origin, channel, event, data });
      if (!serialized) return;
      deliverLocal(channel, serialized.frame);
      if (!enabled) return;
      void getPublisher().then((publisher) => {
        if (!publisher) return;
        void publisher.publish("forge:sse", serialized.message).catch(() => {});
      });
    },
  };
}
