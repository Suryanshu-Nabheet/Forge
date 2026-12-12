import { spawn, type ChildProcess } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { parseSshPort } from "../src/server/ssh-config";
import { freePort } from "./free-port";
import { stopTestServer } from "./server-process";

let app: ChildProcess | null = null;

afterEach(async () => {
  await stopTestServer(app);
  app = null;
});

describe("FORGE_SSH_PORT configuration", () => {
  it.each([
    [undefined, 2222],
    ["0", 0],
    ["1", 1],
    ["02222", 2222],
    ["65535", 65_535],
  ] as const)("parses %s as %i", (input, expected) => {
    expect(parseSshPort(input)).toBe(expected);
  });

  it.each(["", " ", "-1", "+22", "1.5", "1e3", "65536", "999999999999999999999"]) (
    "rejects invalid value %j",
    (input) => {
      expect(() => parseSshPort(input)).toThrow("FORGE_SSH_PORT must be 0 (disabled) or an integer TCP port from 1 to 65535");
    },
  );

  it("fails startup with an actionable error before opening the web listener", async () => {
    const port = await freePort();
    let output = "";
    app = spawn(process.execPath, ["--import", "tsx", "src/server/server.ts"], {
      cwd: process.cwd(),
      detached: true,
      env: { ...process.env, FORGE_PORT: String(port), FORGE_SSH_PORT: "65536" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    app.stdout?.on("data", (chunk: Buffer | string) => { output += chunk.toString(); });
    app.stderr?.on("data", (chunk: Buffer | string) => { output += chunk.toString(); });

    const exitCode = await new Promise<number | null>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("invalid SSH port did not stop startup")), 5_000);
      app!.once("exit", (code) => {
        clearTimeout(timer);
        resolve(code);
      });
      app!.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });

    expect(exitCode).toBe(1);
    expect(output).toContain("FATAL: FORGE_SSH_PORT must be 0 (disabled) or an integer TCP port from 1 to 65535");
    await expect(fetch(`http://127.0.0.1:${port}/login`)).rejects.toThrow();
  });
});
