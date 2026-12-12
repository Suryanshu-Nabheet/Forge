import { createServer } from "node:http";
import { describe, expect, it } from "vitest";
import { closeHttpServer } from "../src/server/http-shutdown";

async function listen(server: ReturnType<typeof createServer>): Promise<string> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("test server did not bind a TCP port");
  return `http://127.0.0.1:${address.port}`;
}

describe("HTTP server shutdown", () => {
  it("waits for an in-flight response to finish before closing", async () => {
    let markRequestStarted!: () => void;
    const requestStarted = new Promise<void>((resolve) => { markRequestStarted = resolve; });
    const server = createServer((_request, response) => {
      markRequestStarted();
      setTimeout(() => response.end("request finished"), 25);
    });
    const baseUrl = await listen(server);

    const responsePromise = fetch(baseUrl);
    await requestStarted;
    const closing = closeHttpServer(server, 1_000);
    const response = await responsePromise;

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("request finished");
    await expect(closing).resolves.toBeUndefined();
  });

  it("force-closes a response that remains active at the drain deadline", async () => {
    let markRequestStarted!: () => void;
    const requestStarted = new Promise<void>((resolve) => { markRequestStarted = resolve; });
    const server = createServer((_request, response) => {
      markRequestStarted();
      response.write("still working");
    });
    const baseUrl = await listen(server);

    const requestPromise = fetch(baseUrl).then((response) => response.text()).then(() => false, () => true);
    await requestStarted;
    await expect(closeHttpServer(server, 50)).resolves.toBeUndefined();
    await expect(requestPromise).resolves.toBe(true);
  });
});
