import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import { stopTestServer } from "./server-process";

describe("test server process cleanup", () => {
  let childPid: number | null = null;
  let markerDirectory: string | null = null;

  afterEach(async () => {
    if (childPid !== null) {
      try {
        process.kill(childPid, "SIGKILL");
      } catch {
        // The child may already have exited as part of the assertion.
      }
      childPid = null;
    }
    if (markerDirectory) await rm(markerDirectory, { recursive: true, force: true });
    markerDirectory = null;
  });

  it("stops descendants even when the detached parent has already exited", async () => {
    markerDirectory = await mkdtemp(path.join(tmpdir(), "forge-server-stop-"));
    const markerPath = path.join(markerDirectory, "stopped");
    const childScript = [
      'const fs = require("node:fs");',
      'process.on("SIGTERM", () => { fs.writeFileSync(process.env.FORGE_TEST_STOP_MARKER, "stopped"); process.exit(0); });',
      'process.stdout.write("ready");',
      'setInterval(() => {}, 1000);',
    ].join("\n");
    const parentScript = [
      'const { spawn } = require("node:child_process");',
      `const child = spawn(process.execPath, ["-e", ${JSON.stringify(childScript)}], { stdio: ["ignore", "pipe", "ignore"] });`,
      'child.stdout.once("data", () => { process.stdout.write(String(child.pid)); child.stdout.destroy(); child.unref(); });',
    ].join("\n");
    const parent = spawn(process.execPath, ["-e", parentScript], {
      detached: true,
      env: { ...process.env, FORGE_TEST_STOP_MARKER: markerPath },
      stdio: ["ignore", "pipe", "ignore"],
    });

    let output = "";
    parent.stdout?.setEncoding("utf8");
    parent.stdout?.on("data", (chunk: string) => { output += chunk; });
    const parentExit = new Promise<void>((resolve, reject) => {
      parent.once("error", reject);
      parent.once("exit", () => resolve());
    });
    await parentExit;
    childPid = Number(output);
    expect(Number.isInteger(childPid)).toBe(true);
    expect(childPid).toBeGreaterThan(0);

    await stopTestServer(parent);
    await expect(readFile(markerPath, "utf8")).resolves.toBe("stopped");
  });
});
