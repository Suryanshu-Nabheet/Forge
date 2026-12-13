import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseWebhookEgressConfig } from "@forge/jobs/webhook-config";
import { freePort } from "./free-port";
import { stopTestServer } from "./server-process";

let app: ChildProcess | null = null;
const startupFailureTimeoutMs = 15_000;

afterEach(async () => {
  await stopTestServer(app);
  app = null;
});

describe("webhook egress configuration", () => {
  it.each([
    [{}, "public"],
    [{ FORGE_WEBHOOK_EGRESS: "public" }, "public"],
    [{ FORGE_WEBHOOK_EGRESS: "private-allow" }, "private-allow"],
    [{ FORGE_WEBHOOK_EGRESS: "allowlist", FORGE_WEBHOOK_PRIVATE_CIDRS: "10.0.0.0/8" }, "allowlist"],
    [{ FORGE_WEBHOOK_ALLOW_PRIVATE_TARGETS: "1" }, "private-allow"],
    [{ FORGE_WEBHOOK_EGRESS: "public", FORGE_WEBHOOK_ALLOW_PRIVATE_TARGETS: "1" }, "public"],
  ])("accepts %j", (env, policy) => {
    expect(parseWebhookEgressConfig(env).policy).toBe(policy);
  });

  it("builds an allowlist from comma and whitespace separated IPv4 and IPv6 CIDRs", () => {
    const config = parseWebhookEgressConfig({
      FORGE_WEBHOOK_EGRESS: "allowlist",
      FORGE_WEBHOOK_PRIVATE_CIDRS: "10.0.0.0/8, 192.168.1.0/24\nfd00::/8",
    });
    expect(config.allowlist?.check("10.2.3.4", "ipv4")).toBe(true);
    expect(config.allowlist?.check("192.168.1.42", "ipv4")).toBe(true);
    expect(config.allowlist?.check("fd00::1", "ipv6")).toBe(true);
    expect(config.allowlist?.check("11.2.3.4", "ipv4")).toBe(false);
  });

  it.each([
    [{ FORGE_WEBHOOK_EGRESS: "sometimes" }, "FORGE_WEBHOOK_EGRESS"],
    [{ FORGE_WEBHOOK_EGRESS: "allowlist" }, "at least one CIDR"],
    [{ FORGE_WEBHOOK_PRIVATE_CIDRS: "10.0.0.0" }, "invalid CIDR"],
    [{ FORGE_WEBHOOK_PRIVATE_CIDRS: "10.0.0.0/8/2" }, "invalid CIDR"],
    [{ FORGE_WEBHOOK_PRIVATE_CIDRS: "10.0.0.0/1e2" }, "invalid CIDR"],
    [{ FORGE_WEBHOOK_PRIVATE_CIDRS: "10.0.0.0/33" }, "outside 0-32"],
    [{ FORGE_WEBHOOK_PRIVATE_CIDRS: "fd00::/129" }, "outside 0-128"],
  ])("rejects invalid settings %j", (env, message) => {
    expect(() => parseWebhookEgressConfig(env)).toThrow(message);
  });

  it("rejects more than 128 CIDRs", () => {
    const cidrs = Array.from({ length: 129 }, () => "10.0.0.0/8").join(",");
    expect(() => parseWebhookEgressConfig({ FORGE_WEBHOOK_PRIVATE_CIDRS: cidrs })).toThrow("at most 128");
  });

  it("fails web startup before opening the listener when configuration is invalid", async () => {
    const port = await freePort();
    let output = "";
    app = spawn(process.execPath, ["--import", "tsx", "src/server/server.ts"], {
      cwd: process.cwd(),
      detached: true,
      env: {
        ...process.env,
        FORGE_PORT: String(port),
        FORGE_SSH_PORT: "0",
        FORGE_WEBHOOK_EGRESS: "allowlist",
        FORGE_WEBHOOK_PRIVATE_CIDRS: "10.0.0.0/33",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    app.stdout?.on("data", (chunk: Buffer | string) => { output += chunk.toString(); });
    app.stderr?.on("data", (chunk: Buffer | string) => { output += chunk.toString(); });

    const exitCode = await new Promise<number | null>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("invalid webhook configuration did not stop startup")), startupFailureTimeoutMs);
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
    expect(output).toContain("FATAL: FORGE_WEBHOOK_PRIVATE_CIDRS CIDR \"10.0.0.0/33\" has a prefix outside 0-32");
    await expect(fetch(`http://127.0.0.1:${port}/login`)).rejects.toThrow();
  });

  it("fails standalone worker startup before it can claim jobs", async () => {
    let output = "";
    app = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
      cwd: path.resolve(process.cwd(), "../worker"),
      detached: true,
      env: { ...process.env, FORGE_WEBHOOK_EGRESS: "not-a-policy" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    app.stdout?.on("data", (chunk: Buffer | string) => { output += chunk.toString(); });
    app.stderr?.on("data", (chunk: Buffer | string) => { output += chunk.toString(); });

    const exitCode = await new Promise<number | null>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("invalid webhook configuration did not stop worker startup")), startupFailureTimeoutMs);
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
    expect(output).toContain('FORGE_WEBHOOK_EGRESS must be "public", "private-allow", or "allowlist"');
  });
});
