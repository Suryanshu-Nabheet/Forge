import { BlockList, isIP } from "node:net";

export type WebhookEgressPolicy = "public" | "private-allow" | "allowlist";

export interface WebhookEgressConfig {
  policy: WebhookEgressPolicy;
  allowlist: BlockList | null;
}

let initializedConfig: WebhookEgressConfig | null = null;

/** Parse and cache webhook egress settings, rejecting mistakes before service startup. */
export function configureWebhookEgress(env: NodeJS.ProcessEnv = process.env): WebhookEgressConfig {
  const config = parseWebhookEgressConfig(env);
  initializedConfig = config;
  return config;
}

/** Resolve the current process settings if startup has not configured them yet. */
export function webhookEgressConfig(): WebhookEgressConfig {
  return initializedConfig ?? configureWebhookEgress();
}

export function parseWebhookEgressConfig(env: NodeJS.ProcessEnv): WebhookEgressConfig {
  const rawPolicy = (env.FORGE_WEBHOOK_EGRESS ?? "").trim().toLowerCase();
  let policy: WebhookEgressPolicy;
  if (!rawPolicy && env.FORGE_WEBHOOK_ALLOW_PRIVATE_TARGETS === "1") policy = "private-allow";
  else if (!rawPolicy || rawPolicy === "public") policy = "public";
  else if (rawPolicy === "private-allow" || rawPolicy === "allowlist") policy = rawPolicy;
  else {
    throw new Error('FORGE_WEBHOOK_EGRESS must be "public", "private-allow", or "allowlist"');
  }

  const rawCidrs = (env.FORGE_WEBHOOK_PRIVATE_CIDRS ?? "").trim();
  const cidrs = rawCidrs ? rawCidrs.split(/[\s,]+/) : [];
  if (cidrs.length > 128) {
    throw new Error("FORGE_WEBHOOK_PRIVATE_CIDRS supports at most 128 CIDR entries");
  }
  if (policy === "allowlist" && cidrs.length === 0) {
    throw new Error("FORGE_WEBHOOK_PRIVATE_CIDRS must contain at least one CIDR when FORGE_WEBHOOK_EGRESS=allowlist");
  }

  const allowlist = cidrs.length ? new BlockList() : null;
  for (const cidr of cidrs) {
    const [network, prefix, ...extra] = cidr.split("/");
    const family = network ? isIP(network) : 0;
    const maxPrefix = family === 4 ? 32 : 128;
    if (extra.length || !network || !prefix || !family || !/^\d+$/.test(prefix)) {
      throw new Error(`FORGE_WEBHOOK_PRIVATE_CIDRS contains invalid CIDR "${cidr}"`);
    }
    const bits = Number(prefix);
    if (!Number.isSafeInteger(bits) || bits < 0 || bits > maxPrefix) {
      throw new Error(`FORGE_WEBHOOK_PRIVATE_CIDRS CIDR "${cidr}" has a prefix outside 0-${maxPrefix}`);
    }
    try {
      allowlist!.addSubnet(network, bits, family === 4 ? "ipv4" : "ipv6");
    } catch {
      throw new Error(`FORGE_WEBHOOK_PRIVATE_CIDRS contains invalid CIDR "${cidr}"`);
    }
  }

  return { policy, allowlist };
}
