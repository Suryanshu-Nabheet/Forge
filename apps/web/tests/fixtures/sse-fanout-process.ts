import { createInterface } from "node:readline";
import Redis from "ioredis";
import { createSseFanout, getSseRedisChannels } from "../../src/server/sse-fanout";

const origin = Number(process.env.FORGE_SSE_TEST_ORIGIN);
const redisUrl = process.env.FORGE_TEST_REDIS_URL;
const deploymentId = process.env.FORGE_DEPLOYMENT_ID;
const redisChannels = getSseRedisChannels(deploymentId);
let rawPublisher: Redis | null = null;
if (!Number.isSafeInteger(origin) || origin <= 0 || !redisUrl) {
  throw new Error("SSE fixture requires a valid origin and FORGE_TEST_REDIS_URL");
}

const fanout = createSseFanout({
  origin,
  enabled: true,
  deploymentId,
  deliverLocal: (channel, frame) => write({ type: "frame", channel, frame }),
  initialize: async ({ onMessage, onAuthorizationInvalidation }) => {
    const publisher = new Redis(redisUrl, {
      maxRetriesPerRequest: 1,
      connectTimeout: 2_000,
      lazyConnect: true,
    });
    let subscriber: ReturnType<typeof publisher.duplicate> | undefined;
    try {
      await publisher.connect();
      rawPublisher = publisher;
      subscriber = publisher.duplicate();
      await subscriber.connect();
      subscriber.on("message", (channel, message) => {
        if (channel === redisChannels.events) onMessage(message);
        else if (channel === redisChannels.authorizationInvalidation && /^([1-9]\d*):([1-9]\d*)$/.test(message)) {
          const [sourceValue, userValue] = message.split(":");
          const source = Number(sourceValue);
          const userId = Number(userValue);
          if (Number.isSafeInteger(source) && Number.isSafeInteger(userId)) onAuthorizationInvalidation(userId, source);
        }
      });
      await subscriber.subscribe(redisChannels.events, redisChannels.authorizationInvalidation);
      const activeSubscriber = subscriber;
      if (!activeSubscriber) throw new Error("Redis SSE fixture subscriber was not initialized");
      return {
        publish: (channel, message) => publisher.publish(channel, message),
        invalidateUserAuthorization: (userId) => publisher.publish(redisChannels.authorizationInvalidation, `${origin}:${userId}`),
        close: async () => {
          await Promise.all([activeSubscriber.quit(), publisher.quit()]);
          rawPublisher = null;
        },
      };
    } catch (error) {
      rawPublisher = null;
      subscriber?.disconnect();
      publisher.disconnect();
      throw error;
    }
  },
});

function write(message: unknown): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

const input = createInterface({ input: process.stdin });
input.on("line", (line) => {
  try {
    const command = JSON.parse(line) as {
      type?: string;
      id?: number;
      message?: string;
      channel?: string;
      event?: string;
      data?: unknown;
    };
    if (command.type === "raw") {
      if (!rawPublisher || typeof command.message !== "string" || !Number.isSafeInteger(command.id)) {
        throw new Error("SSE fixture raw-publish command is incomplete");
      }
      void rawPublisher.publish(redisChannels.events, command.message).then(() => {
        write({ type: "raw-published", id: command.id });
      }).catch((error: unknown) => {
        process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      });
      return;
    }
    if (command.type === "close") {
      void fanout.close().then(() => {
        input.close();
        process.stdin.pause();
      }).catch((error: unknown) => {
        process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
        process.exitCode = 1;
        input.close();
        process.stdin.pause();
      });
      return;
    }
    if (!command.channel || !command.event) throw new Error("SSE fixture publish command is incomplete");
    fanout.publish(command.channel, command.event, command.data);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  }
});

fanout.start().then((ready) => {
  if (!ready) throw new Error("Redis fanout did not become ready");
  write({ type: "ready", origin });
}).catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  process.exitCode = 1;
});
