import { describe, expect, it } from "vitest";
import { parseWebhookListResponse } from "../src/components/webhook-response";

const delivery = {
  id: 8,
  event: "push",
  status: "failed",
  responseStatus: 503,
  durationMs: 42,
  error: "receiver unavailable",
  createdAt: "2026-12-14T12:00:00.000Z",
};
const hook = {
  id: 3,
  url: "https://hooks.example.test/forge",
  events: ["push", "pull_request"],
  active: true,
  createdAt: "2026-12-14T11:00:00.000Z",
  deliveries: [delivery],
};

describe("webhook list response parsing", () => {
  it("accepts valid hooks with recent delivery records and empty lists", () => {
    expect(parseWebhookListResponse({ webhooks: [hook] })).toEqual([hook]);
    expect(parseWebhookListResponse({ webhooks: [] })).toEqual([]);
  });

  it("rejects malformed hook and nested delivery records", () => {
    const invalidHooks: unknown[] = [
      null,
      { ...hook, id: 0 },
      { ...hook, url: " " },
      { ...hook, events: ["unknown"] },
      { ...hook, events: ["push", "push"] },
      { ...hook, active: "yes" },
      { ...hook, createdAt: "not-a-date" },
      { ...hook, deliveries: [null] },
      { ...hook, deliveries: [{ ...delivery, status: "queued" }] },
      { ...hook, deliveries: [{ ...delivery, responseStatus: 99 }] },
      { ...hook, deliveries: [{ ...delivery, durationMs: -1 }] },
      { ...hook, deliveries: [{ ...delivery, error: 12 }] },
      { ...hook, deliveries: [{ ...delivery, createdAt: "invalid" }] },
      { ...hook, deliveries: [delivery, delivery] },
      { ...hook, deliveries: Array.from({ length: 11 }, (_, index) => ({ ...delivery, id: index + 1 })) },
    ];

    for (const invalid of invalidHooks) expect(parseWebhookListResponse({ webhooks: [invalid] })).toBeNull();
    expect(parseWebhookListResponse({ webhooks: [hook, hook] })).toBeNull();
    expect(parseWebhookListResponse({ webhooks: Array.from({ length: 21 }, (_, index) => ({ ...hook, id: index + 1 })) })).toBeNull();
    expect(parseWebhookListResponse({ webhooks: "invalid" })).toBeNull();
  });
});
