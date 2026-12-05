import { afterEach, describe, expect, it } from "vitest";
import {
  clientIpFromRequest,
  resolveClientIp,
  signClientIpForServer,
  trustedProxyBlockListFromConfig,
} from "../src/server/client-ip";

const originalForgeSecret = process.env.FORGE_SECRET;
const originalHookToken = process.env.FORGE_HOOK_TOKEN;

afterEach(() => {
  if (originalForgeSecret === undefined) delete process.env.FORGE_SECRET;
  else process.env.FORGE_SECRET = originalForgeSecret;
  if (originalHookToken === undefined) delete process.env.FORGE_HOOK_TOKEN;
  else process.env.FORGE_HOOK_TOKEN = originalHookToken;
});

describe("trusted client IP context", () => {
  it("ignores forwarded addresses from an untrusted socket peer", () => {
    const proxies = trustedProxyBlockListFromConfig("192.0.2.0/24").blockList!;
    expect(resolveClientIp("198.51.100.8", "203.0.113.9", proxies)).toBe("198.51.100.8");
  });

  it("accepts one valid forwarded IP from a configured proxy and rejects ambiguous chains", () => {
    const proxies = trustedProxyBlockListFromConfig("192.0.2.0/24").blockList!;
    expect(resolveClientIp("192.0.2.8", "203.0.113.9", proxies)).toBe("203.0.113.9");
    expect(resolveClientIp("192.0.2.8", "203.0.113.9, 198.51.100.4", proxies)).toBe("192.0.2.8");
    expect(resolveClientIp("192.0.2.8", "not-an-ip", proxies)).toBe("192.0.2.8");
  });

  it("requires a valid signature for request IP metadata", () => {
    process.env.FORGE_SECRET = "test-signing-key";
    process.env.FORGE_HOOK_TOKEN = "fallback-key";
    const ip = "203.0.113.7";
    const signature = signClientIpForServer(ip)!;
    const trustedRequest = new Request("http://forge.test", {
      headers: { "x-forge-client-ip": ip, "x-forge-client-ip-signature": signature },
    });
    expect(clientIpFromRequest(trustedRequest)).toBe(ip);

    const spoofedRequest = new Request("http://forge.test", {
      headers: { "x-forge-client-ip": ip, "x-forge-client-ip-signature": "0".repeat(64) },
    });
    expect(clientIpFromRequest(spoofedRequest)).toBeNull();
  });

  it("rejects invalid proxy CIDRs", () => {
    expect(trustedProxyBlockListFromConfig("203.0.113.0/99").error).toMatch(/prefix/i);
    expect(trustedProxyBlockListFromConfig("0.0.0.0/0").error).toMatch(/prefix/i);
  });
});
