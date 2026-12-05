import { createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { BlockList, isIP } from "node:net";

const CLIENT_IP_HEADER = "x-forge-client-ip";
const CLIENT_IP_SIGNATURE_HEADER = "x-forge-client-ip-signature";

function normalizeIp(value: string): string {
  const trimmed = value.trim();
  if (trimmed.toLowerCase().startsWith("::ffff:")) {
    const ipv4 = trimmed.slice(7);
    if (isIP(ipv4) === 4) return ipv4;
  }
  return trimmed.toLowerCase();
}

export function trustedProxyBlockListFromConfig(config: string): { blockList: BlockList | null; error: string | null } {
  const blockList = new BlockList();
  for (const entry of config.split(",").map((value) => value.trim()).filter(Boolean)) {
    const parts = entry.split("/");
    if (parts.length > 2) return { blockList: null, error: "FORGE_TRUSTED_PROXY_CIDRS contains an invalid network" };
    const address = normalizeIp(parts[0]!);
    const version = isIP(address);
    if (!version) return { blockList: null, error: "FORGE_TRUSTED_PROXY_CIDRS must contain valid IP addresses or CIDRs" };
    const maxPrefix = version === 4 ? 32 : 128;
    const prefix = parts[1] === undefined ? maxPrefix : Number(parts[1]);
    if (!Number.isInteger(prefix) || prefix < 1 || prefix > maxPrefix) {
      return { blockList: null, error: "FORGE_TRUSTED_PROXY_CIDRS contains an invalid prefix length" };
    }
    try {
      blockList.addSubnet(address, prefix, version === 4 ? "ipv4" : "ipv6");
    } catch {
      return { blockList: null, error: "FORGE_TRUSTED_PROXY_CIDRS contains an invalid network" };
    }
  }
  return { blockList, error: null };
}

const trustedProxyConfig = trustedProxyBlockListFromConfig(process.env.FORGE_TRUSTED_PROXY_CIDRS ?? "");
export const trustedProxyConfigError = trustedProxyConfig.error;

export function resolveClientIp(
  remoteAddress: string | null | undefined,
  forwardedFor: string | string[] | undefined,
  trustedProxies: BlockList | null = trustedProxyConfig.blockList,
): string | null {
  if (!remoteAddress) return null;
  const peer = normalizeIp(remoteAddress);
  const peerVersion = isIP(peer);
  if (!peerVersion) return null;
  const peerType = peerVersion === 4 ? "ipv4" : "ipv6";
  if (!trustedProxies?.check(peer, peerType)) return peer;

  // Configure the final trusted proxy to overwrite X-Forwarded-For with one
  // address. A chain is ambiguous without a complete trusted-proxy chain.
  if (typeof forwardedFor !== "string" || forwardedFor.includes(",")) return peer;
  const client = normalizeIp(forwardedFor);
  return isIP(client) ? client : peer;
}

function signingKey(): string | null {
  return process.env.FORGE_SECRET || process.env.FORGE_HOOK_TOKEN || null;
}

export function signClientIpForServer(ip: string): string | null {
  const key = signingKey();
  return key ? createHmac("sha256", key).update(ip).digest("hex") : null;
}

/** Overwrite client-supplied context before passing a request to Next. */
export function attachTrustedClientIp(request: IncomingMessage): void {
  delete request.headers[CLIENT_IP_HEADER];
  delete request.headers[CLIENT_IP_SIGNATURE_HEADER];
  const ip = resolveClientIp(request.socket.remoteAddress, request.headers["x-forwarded-for"]);
  const signature = ip ? signClientIpForServer(ip) : null;
  if (!ip || !signature) return;
  request.headers[CLIENT_IP_HEADER] = ip;
  request.headers[CLIENT_IP_SIGNATURE_HEADER] = signature;
}

/** Read only server-attested client IP metadata; raw forwarding headers are never trusted here. */
export function clientIpFromRequest(request: Request): string | null {
  const ipHeader = request.headers.get(CLIENT_IP_HEADER);
  const signatureHeader = request.headers.get(CLIENT_IP_SIGNATURE_HEADER);
  if (!ipHeader || !signatureHeader || !/^[a-f0-9]{64}$/i.test(signatureHeader)) return null;
  const ip = normalizeIp(ipHeader);
  if (!isIP(ip)) return null;
  const expected = signClientIpForServer(ip);
  if (!expected) return null;
  const expectedBytes = Buffer.from(expected, "hex");
  const presentedBytes = Buffer.from(signatureHeader, "hex");
  return expectedBytes.length === presentedBytes.length && timingSafeEqual(expectedBytes, presentedBytes) ? ip : null;
}
