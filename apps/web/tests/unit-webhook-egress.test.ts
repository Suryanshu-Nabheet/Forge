import { afterEach, describe, expect, it, vi } from "vitest";
import { configureWebhookEgress } from "@forge/jobs/webhook-config";
import { resolveWebhookTarget } from "@forge/jobs";

const publicIpv4 = "93.184.216.34";

afterEach(() => {
  configureWebhookEgress({});
});

describe("webhook DNS egress validation", () => {
  it.each([
    [[{ address: publicIpv4, family: 4 }, { address: "10.2.3.4", family: 4 }]],
    [[{ address: "10.2.3.4", family: 4 }, { address: publicIpv4, family: 4 }]],
  ])("rejects a DNS answer set containing both public and private IPv4 addresses", async (answers) => {
    configureWebhookEgress({ FORGE_WEBHOOK_EGRESS: "public" });
    const resolveHost = vi.fn(async () => answers);

    await expect(resolveWebhookTarget("https://hooks.example.test/events", resolveHost))
      .rejects.toThrow("must resolve only to public addresses");
    expect(resolveHost).toHaveBeenCalledExactlyOnceWith("hooks.example.test");
  });

  it("checks every allowlist DNS answer, even when the first address is allowed", async () => {
    configureWebhookEgress({
      FORGE_WEBHOOK_EGRESS: "allowlist",
      FORGE_WEBHOOK_PRIVATE_CIDRS: "10.0.0.0/8",
    });
    const resolveHost = vi.fn(async () => [
      { address: "10.2.3.4", family: 4 },
      { address: "192.168.1.10", family: 4 },
    ]);

    await expect(resolveWebhookTarget("https://hooks.example.test/events", resolveHost))
      .rejects.toThrow("outside the FORGE_WEBHOOK_PRIVATE_CIDRS allowlist");
  });

  it.each([
    ["::ffff:127.0.0.1", "IPv4-mapped dotted address"],
    ["::ffff:7f00:1", "IPv4-mapped hexadecimal address"],
    ["0:0:0:0:0:ffff:7f00:1", "expanded IPv4-mapped hexadecimal address"],
  ])("rejects mapped loopback DNS targets (%s)", async (address) => {
    configureWebhookEgress({ FORGE_WEBHOOK_EGRESS: "public" });
    const resolveHost = vi.fn(async () => [{ address, family: 6 }]);

    await expect(resolveWebhookTarget("https://hooks.example.test/events", resolveHost))
      .rejects.toThrow("must resolve only to public addresses");
  });

  it("evaluates an IPv4-mapped public address using its embedded IPv4 policy", async () => {
    configureWebhookEgress({ FORGE_WEBHOOK_EGRESS: "public" });
    const resolveHost = vi.fn(async () => [{ address: "::ffff:5db8:d822", family: 6 }]);

    await expect(resolveWebhookTarget("https://hooks.example.test/events", resolveHost))
      .resolves.toMatchObject({ address: "::ffff:5db8:d822", family: 6 });
  });

  it("matches mapped allowlist targets against IPv4 CIDRs", async () => {
    configureWebhookEgress({
      FORGE_WEBHOOK_EGRESS: "allowlist",
      FORGE_WEBHOOK_PRIVATE_CIDRS: "10.0.0.0/8",
    });
    const resolveHost = vi.fn(async () => [{ address: "::ffff:a01:203", family: 6 }]);

    await expect(resolveWebhookTarget("https://hooks.example.test/events", resolveHost))
      .resolves.toMatchObject({ address: "::ffff:a01:203", family: 6 });
  });
});
