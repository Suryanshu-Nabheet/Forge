import { spawn, type ChildProcess } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_SSE_ENVELOPE_BYTES } from "../src/server/sse-envelope";

interface ChildMessage {
  type: "ready" | "frame" | "raw-published";
  id?: number;
  origin?: number;
  channel?: string;
  frame?: string;
}

const redisChildren: ChildProcess[] = [];
const baseRedisUrl = process.env.FORGE_TEST_REDIS_URL;

function redisTestUrl(): string {
  if (!baseRedisUrl) throw new Error("FORGE_TEST_REDIS_URL is not configured");
  const url = new URL(baseRedisUrl);
  url.pathname = "/15";
  return url.toString();
}

function startReplica(origin: number, deploymentId = "sse-tests") {
  const child = spawn(process.execPath, ["--import", "tsx", "tests/fixtures/sse-fanout-process.ts"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      FORGE_SSE_TEST_ORIGIN: String(origin),
      FORGE_DEPLOYMENT_ID: deploymentId,
      FORGE_TEST_REDIS_URL: redisTestUrl(),
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  redisChildren.push(child);
  const messages: ChildMessage[] = [];
  let stdout = "";
  let stderr = "";
  child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
    stdout += chunk;
    const lines = stdout.split("\n");
    stdout = lines.pop() ?? "";
    for (const line of lines) {
      try { messages.push(JSON.parse(line) as ChildMessage); } catch { /* ignore non-protocol output */ }
    }
  });
  child.stderr!.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
  return {
    child,
    messages,
    get stderr() { return stderr; },
    send(command: { channel: string; event: string; data: unknown }) {
      child.stdin!.write(`${JSON.stringify(command)}\n`);
    },
    sendRaw(id: number, message: string) {
      child.stdin!.write(`${JSON.stringify({ type: "raw", id, message })}\n`);
    },
    async shutdown() {
      child.stdin!.write('{"type":"close"}\n');
      await vi.waitFor(() => expect(child.exitCode ?? child.signalCode).not.toBeNull(), { timeout: 5_000 });
      expect(child.exitCode).toBe(0);
      expect(child.signalCode).toBeNull();
    },
    async waitFor(predicate: (message: ChildMessage) => boolean) {
      await vi.waitFor(() => {
        if (child.exitCode !== null) throw new Error(`SSE test replica exited: ${stderr}`);
        expect(messages.some(predicate)).toBe(true);
      }, { timeout: 10_000, interval: 25 });
    },
  };
}

afterEach(() => {
  for (const child of redisChildren.splice(0)) {
    child.kill("SIGTERM");
  }
});

describe.skipIf(!baseRedisUrl)("cross-process Redis SSE fanout", () => {
  it("relays valid events once and rejects malformed or oversized envelopes across processes", async () => {
    const replicaA = startReplica(101);
    const replicaB = startReplica(202);
    await Promise.all([
      replicaA.waitFor((message) => message.type === "ready"),
      replicaB.waitFor((message) => message.type === "ready"),
    ]);

    replicaA.send({
      channel: "acme/widget/pr-7",
      event: "log",
      data: { id: 4_001, level: "info", message: "build finished" },
    });
    const isFrame = (message: ChildMessage) => message.type === "frame";
    await replicaB.waitFor(isFrame);

    const publisherFrames = replicaA.messages.filter(isFrame);
    const receiverFrames = replicaB.messages.filter(isFrame);
    expect(publisherFrames).toHaveLength(1);
    expect(receiverFrames).toHaveLength(1);
    expect(receiverFrames[0]).toMatchObject({
      channel: "acme/widget/pr-7",
      frame: 'event: log\ndata: {"id":4001,"level":"info","message":"build finished"}\n\n',
    });

    const malformedMessages = [
      "{",
      JSON.stringify({ origin: 101, channel: "untrusted/channel", event: "log", data: { id: 4_002 } }),
      " ".repeat(MAX_SSE_ENVELOPE_BYTES + 1),
    ];
    malformedMessages.forEach((message, index) => replicaA.sendRaw(index + 1, message));
    await Promise.all(malformedMessages.map((_message, index) =>
      replicaA.waitFor((message) => message.type === "raw-published" && message.id === index + 1)));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(replicaA.messages.filter(isFrame)).toHaveLength(1);
    expect(replicaB.messages.filter(isFrame)).toHaveLength(1);

    await Promise.all([replicaA.shutdown(), replicaB.shutdown()]);
  });

  it("does not relay frames between separate Forge deployments sharing Redis", async () => {
    const replicaA = startReplica(303, "installation-a");
    const replicaB = startReplica(404, "installation-b");
    await Promise.all([
      replicaA.waitFor((message) => message.type === "ready"),
      replicaB.waitFor((message) => message.type === "ready"),
    ]);

    replicaA.send({ channel: "acme/widget/pr-7", event: "log", data: { id: 4_100 } });
    await replicaA.waitFor((message) => message.type === "frame");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(replicaB.messages.filter((message) => message.type === "frame")).toHaveLength(0);
    await Promise.all([replicaA.shutdown(), replicaB.shutdown()]);
  });
});
