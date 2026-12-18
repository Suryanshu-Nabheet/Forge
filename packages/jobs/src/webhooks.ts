// Webhook delivery: fan out signed events (push / pull_request / pr_merged)
// inline to registered hooks, and recover pending rows abandoned by a crash.

import { createHmac, timingSafeEqual } from "node:crypto";
import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { and, eq, lt } from "drizzle-orm";
import { db, webhooks, webhookDeliveries, type DbSession } from "@forge/db";
import type { WebhookPayload } from "@forge/shared";
import { webhookEgressConfig } from "./webhook-config";

const TIMEOUT_MS = 10_000;
const INTERRUPTED_DELIVERY_AGE_MS = 60_000;
const MAX_RESPONSE_BYTES = 64 * 1024;
const MAX_FAILURE_MESSAGE_CHARS = 512;
const privateNetworks = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 4],
] as const) privateNetworks.addSubnet(network, prefix, "ipv4");
for (const [network, prefix] of [
  ["::", 128], ["::1", 128], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8],
  ["2001:db8::", 32], ["2002::", 16],
] as const) privateNetworks.addSubnet(network, prefix, "ipv6");

/** Mark deliveries abandoned by a crashed process as retryable failures. */
export async function recoverInterruptedWebhookDeliveries(database: DbSession = db): Promise<number> {
  const olderThan = new Date(Date.now() - INTERRUPTED_DELIVERY_AGE_MS);
  const rows = await database.update(webhookDeliveries).set({
    status: "failed",
    error: "delivery was interrupted before completion; retry it from webhook settings",
  }).where(and(
    eq(webhookDeliveries.status, "pending"),
    lt(webhookDeliveries.createdAt, olderThan),
  )).returning({ id: webhookDeliveries.id });
  return rows.length;
}

const ipv4MappedAddresses = new BlockList();
ipv4MappedAddresses.addSubnet("::ffff:0:0", 96, "ipv6");

interface WebhookTarget { url: URL; address: string; family: 4 | 6 }
type ResolvedAddress = { address: string; family: number };
type HostResolver = (hostname: string) => Promise<ResolvedAddress[]>;

/** Resolve and pin a webhook destination while rejecting private/reserved ranges. */
export async function resolveWebhookTarget(rawUrl: string, resolveHost: HostResolver = lookupWithTimeout): Promise<WebhookTarget> {
  const url = new URL(rawUrl);
  if (!new Set(["http:", "https:"]).has(url.protocol) || url.username || url.password || url.hash) {
    throw new Error("webhook URL must be http(s), without credentials or fragments");
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!hostname || hostname.endsWith(".localhost") || hostname.endsWith(".local") || hostname.endsWith(".internal")) {
    throw new Error("webhook destination must be publicly routable");
  }

  const literalFamily = isIP(hostname);
  const addresses = literalFamily
    ? [{ address: hostname, family: literalFamily }]
    : await resolveHost(hostname);
  if (addresses.length === 0) throw new Error("webhook hostname did not resolve");

  // Egress policy (replaces the old NODE_ENV-gated escape hatch, which was
  // unusable in production by construction):
  //   FORGE_WEBHOOK_EGRESS=public          → only public addresses (default)
  //   FORGE_WEBHOOK_EGRESS=private-allow   → private ranges allowed too
  //   FORGE_WEBHOOK_EGRESS=allowlist        → only IPs inside FORGE_WEBHOOK_PRIVATE_CIDRS
  // The old FORGE_WEBHOOK_ALLOW_PRIVATE_TARGETS=1 keeps working (dev escape).
  const { policy, allowlist } = webhookEgressConfig();
  if (policy === "public" && addresses.some(({ address, family }) => !isPublicAddress(address, family))) {
    throw new Error("webhook destination must resolve only to public addresses");
  }
  if (policy === "allowlist" && addresses.some(({ address, family }) => !isAllowedCidr(address, family, allowlist!))) {
    throw new Error("webhook destination is outside the FORGE_WEBHOOK_PRIVATE_CIDRS allowlist");
  }
  const chosen = addresses[0]!;
  return { url, address: chosen.address, family: chosen.family as 4 | 6 };
}


function boundedFailureMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.length <= MAX_FAILURE_MESSAGE_CHARS
    ? message
    : `${message.slice(0, MAX_FAILURE_MESSAGE_CHARS - 1)}…`;
}

/** Match an address against the validated startup allowlist. */
function isAllowedCidr(address: string, family: number, allowlist: BlockList): boolean {
  const mappedIpv4 = family === 6 ? ipv4MappedIpv4(address) : null;
  return mappedIpv4
    ? allowlist.check(mappedIpv4, "ipv4")
    : allowlist.check(address, family === 6 ? "ipv6" : "ipv4");
}

async function lookupWithTimeout(hostname: string): Promise<Array<{ address: string; family: number }>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      lookup(hostname, { all: true, verbatim: true }),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("webhook DNS lookup timed out")), TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function isPublicAddress(address: string, family: number): boolean {
  if (family === 4) return !privateNetworks.check(address, "ipv4");
  if (family !== 6) return false;
  const mappedIpv4 = ipv4MappedIpv4(address);
  if (mappedIpv4) return isPublicAddress(mappedIpv4, 4);
  if (!/^[23]/.test(address.toLowerCase())) return false;
  if (privateNetworks.check(address, "ipv6")) return false;
  return true;
}

/** Return the embedded IPv4 for any valid IPv4-mapped IPv6 spelling. */
function ipv4MappedIpv4(address: string): string | null {
  if (!ipv4MappedAddresses.check(address, "ipv6")) return null;
  const halves = address.toLowerCase().split("::");
  const parseSide = (side: string): number[] => side ? side.split(":").flatMap((part) => {
    if (!part.includes(".")) return [Number.parseInt(part, 16)];
    const octets = part.split(".").map(Number);
    return [(octets[0]! << 8) | octets[1]!, (octets[2]! << 8) | octets[3]!];
  }) : [];
  const left = parseSide(halves[0] ?? "");
  const right = parseSide(halves[1] ?? "");
  const groups = [...left, ...Array<number>(8 - left.length - right.length).fill(0), ...right];
  if (groups.length !== 8 || groups.slice(0, 5).some((group) => group !== 0) || groups[5] !== 0xffff) return null;
  const high = groups[6]!;
  const low = groups[7]!;
  return `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`;
}

/** POST to a resolved IP so DNS rebinding cannot change the destination. */
function postWebhook(target: WebhookTarget, headers: Record<string, string>, body: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const { url, address, family } = target;
    const secure = url.protocol === "https:";
    const hostname = url.hostname.replace(/^\[|\]$/g, "");
    const hostHeader = url.port ? `${url.hostname}:${url.port}` : url.hostname;
    const req = (secure ? httpsRequest : httpRequest)({
      hostname: address,
      family,
      port: url.port ? Number(url.port) : secure ? 443 : 80,
      method: "POST",
      path: `${url.pathname}${url.search}`,
      headers: { ...headers, Host: hostHeader, "Content-Length": Buffer.byteLength(body) },
      ...(secure && !isIP(hostname) ? { servername: hostname } : {}),
    }, (res) => {
      let read = 0;
      res.on("data", (chunk: Buffer) => {
        read += chunk.length;
        if (read > MAX_RESPONSE_BYTES) req.destroy(new Error("webhook response exceeded size limit"));
      });
      res.on("end", () => resolve(res.statusCode ?? 0));
      res.on("error", reject);
    });
    req.setTimeout(TIMEOUT_MS, () => req.destroy(new Error("webhook request timed out")));
    req.on("error", reject);
    req.end(body);
  });
}

/** Sign a payload body with a hook's secret (GitHub-style X-Forge-Signature). */
export function signPayload(secret: string, body: string): string {
  return `sha256=${createHmac("sha256", secret).update(body, "utf8").digest("hex")}`;
}

/** Constant-time signature verification (for tests / receivers). */

/**
 * Enqueue + deliver a webhook event to every matching, active hook on a repo.
 * Called from post-receive (push) and PR lifecycle handlers. Delivery failures
 * never throw into the caller — each hook gets its own delivery row.
 */
export async function dispatchWebhookEvent(
  repoId: number,
  payload: WebhookPayload,
  idempotencyKey?: string,
): Promise<number> {
  const event = payload.event;
  const hooks = await db.select().from(webhooks).where(eq(webhooks.repoId, repoId));
  const matching = hooks.filter((h) => h.active && (h.events ?? []).includes(event));

  let delivered = 0;
  for (const hook of matching) {
    const body = JSON.stringify(payload);
    const signature = signPayload(hook.secret, body);
    const [delivery] = await db.insert(webhookDeliveries).values({
      webhookId: hook.id,
      event,
      dedupeKey: idempotencyKey ?? null,
      status: "pending",
      payload,
    }).onConflictDoNothing({
      target: [webhookDeliveries.webhookId, webhookDeliveries.dedupeKey],
    }).returning({ id: webhookDeliveries.id });
    if (!delivery) continue;

    const started = Date.now();
    let status: "delivered" | "failed" = "failed";
    let responseStatus: number | null = null;
    let error: string | null = null;

    try {
      const target = await resolveWebhookTarget(hook.url);
      responseStatus = await postWebhook(target, {
        "Content-Type": "application/json",
        "X-Forge-Event": event,
        "X-Forge-Signature": signature,
        "X-Forge-Delivery": String(delivery!.id),
        "User-Agent": "Forge-Webhook/1.0",
      }, body);
      status = responseStatus >= 200 && responseStatus < 300 ? "delivered" : "failed";
      if (status === "failed") error = `endpoint responded ${responseStatus}`;
    } catch (err) {
      error = boundedFailureMessage(err);
    }

    await db.update(webhookDeliveries).set({
      status,
      responseStatus,
      durationMs: Date.now() - started,
      error,
    }).where(eq(webhookDeliveries.id, delivery!.id));

    if (status === "delivered") delivered++;
  }
  return delivered;
}

/** Ping event: sent when a hook is created to verify reachability. */
export function pingPayload(org: string, name: string, visibility: "public" | "private"): WebhookPayload {
  return {
    event: "ping",
    repository: { org, name, visibility },
  };
}

/**
 * Retry a recorded delivery: re-sign the stored payload with the hook's
 * current secret and deliver it again through the same SSRF-hardened
 * pipeline. Records a NEW delivery row (the original stays as history).
 * Returns the new delivery id. Throws only for caller errors (unknown
 * delivery / hook); the delivery attempt itself is recorded, never thrown.
 */
export async function redeliverWebhook(deliveryId: number): Promise<number> {
  const deliveryRows = await db.select().from(webhookDeliveries).where(eq(webhookDeliveries.id, deliveryId)).limit(1);
  const delivery = deliveryRows[0];
  if (!delivery) throw new Error("delivery not found");
  const hookRows = await db.select().from(webhooks).where(eq(webhooks.id, delivery.webhookId)).limit(1);
  const hook = hookRows[0];
  if (!hook) throw new Error("webhook not found");
  if (!hook.active) throw new Error("webhook is inactive");

  const payload = delivery.payload as WebhookPayload;
  const event = payload.event ?? delivery.event;
  const body = JSON.stringify(payload);
  const signature = signPayload(hook.secret, body);
  const [row] = await db.insert(webhookDeliveries).values({
    webhookId: hook.id,
    event,
    status: "pending",
    payload,
  }).returning({ id: webhookDeliveries.id });

  const started = Date.now();
  let status: "delivered" | "failed" = "failed";
  let responseStatus: number | null = null;
  let error: string | null = null;
  try {
    const target = await resolveWebhookTarget(hook.url);
    responseStatus = await postWebhook(target, {
      "Content-Type": "application/json",
      "X-Forge-Event": event,
      "X-Forge-Signature": signature,
      "X-Forge-Delivery": String(row!.id),
      "User-Agent": "Forge-Webhook/1.0",
    }, body);
    status = responseStatus >= 200 && responseStatus < 300 ? "delivered" : "failed";
    if (status === "failed") error = `endpoint responded ${responseStatus}`;
  } catch (err) {
    error = boundedFailureMessage(err);
  }
  await db.update(webhookDeliveries).set({
    status,
    responseStatus,
    durationMs: Date.now() - started,
    error,
  }).where(eq(webhookDeliveries.id, row!.id));
  return row!.id;
}
