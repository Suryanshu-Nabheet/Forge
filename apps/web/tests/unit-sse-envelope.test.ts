import { describe, expect, it } from "vitest";
import {
  isSseChannel,
  MAX_SSE_ENVELOPE_BYTES,
  parseSseEnvelope,
  serializeSseEnvelope,
} from "../src/server/sse-envelope";

describe("Redis SSE envelopes", () => {
  it("accepts only authorized channel shapes and bounded event names", () => {
    expect(isSseChannel("pr-activity")).toBe(true);
    expect(isSseChannel("job-12")).toBe(true);
    expect(isSseChannel("acme/repo_name.js/pr-3")).toBe(true);
    expect(isSseChannel("other-channel")).toBe(false);
    expect(isSseChannel("acme/repo/pr-0")).toBe(false);
    expect(isSseChannel("job-9007199254740992")).toBe(false);
    expect(isSseChannel("acme/repo/pr-4\nevent: forged")).toBe(false);
    expect(serializeSseEnvelope({ origin: 12, channel: "job-12", event: "log", data: { message: "ready" } }))
      .toMatchObject({ frame: 'event: log\ndata: {"message":"ready"}\n\n' });
    expect(serializeSseEnvelope({ origin: 12, channel: "job-12", event: "log\ndata: forged", data: {} })).toBeNull();
  });

  it("rejects malformed, invalid and oversized inbound messages", () => {
    expect(parseSseEnvelope("not json")).toBeNull();
    expect(parseSseEnvelope(JSON.stringify({ origin: 1, channel: "bad", event: "log", data: {} }))).toBeNull();
    expect(parseSseEnvelope(JSON.stringify({ origin: 0, channel: "job-1", event: "log", data: {} }))).toBeNull();
    expect(parseSseEnvelope(JSON.stringify({ origin: 1, channel: "job-1", event: "log\n", data: {} }))).toBeNull();
    expect(parseSseEnvelope(" ".repeat(MAX_SSE_ENVELOPE_BYTES + 1))).toBeNull();
  });

  it("rejects outbound payloads exceeding the serialized byte budget", () => {
    const oversizedData = "é".repeat(MAX_SSE_ENVELOPE_BYTES);
    expect(serializeSseEnvelope({ origin: 1, channel: "job-1", event: "log", data: oversizedData })).toBeNull();
    const cyclic: { self?: unknown } = {};
    cyclic.self = cyclic;
    expect(serializeSseEnvelope({ origin: 1, channel: "job-1", event: "log", data: cyclic })).toBeNull();
  });
});
