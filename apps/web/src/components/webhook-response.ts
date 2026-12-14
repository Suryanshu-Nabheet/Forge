export interface WebhookDelivery {
  id: number;
  event: string;
  status: "pending" | "delivered" | "failed";
  responseStatus: number | null;
  durationMs: number | null;
  error: string | null;
  createdAt: string;
}

export interface WebhookHook {
  id: number;
  url: string;
  events: string[];
  active: boolean;
  createdAt: string;
  deliveries: WebhookDelivery[];
}

const WEBHOOK_EVENTS = new Set(["push", "pull_request", "pr_merged", "ping", "release"]);
const DELIVERY_STATUSES = new Set(["pending", "delivered", "failed"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isDateString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && Number.isFinite(Date.parse(value));
}

function parseDelivery(value: unknown): WebhookDelivery | null {
  if (!isRecord(value)) return null;
  const { id, event, status, responseStatus, durationMs, error, createdAt } = value;
  if (!Number.isSafeInteger(id) || (id as number) <= 0) return null;
  if (typeof event !== "string" || !WEBHOOK_EVENTS.has(event)) return null;
  if (typeof status !== "string" || !DELIVERY_STATUSES.has(status)) return null;
  if (responseStatus !== null && (!Number.isInteger(responseStatus) || (responseStatus as number) < 100 || (responseStatus as number) > 599)) return null;
  if (durationMs !== null && (!Number.isSafeInteger(durationMs) || (durationMs as number) < 0)) return null;
  if (error !== null && typeof error !== "string") return null;
  if (!isDateString(createdAt)) return null;
  return { id: id as number, event, status: status as WebhookDelivery["status"], responseStatus: responseStatus as number | null, durationMs: durationMs as number | null, error, createdAt };
}

function parseHook(value: unknown): WebhookHook | null {
  if (!isRecord(value)) return null;
  const { id, url, events, active, createdAt, deliveries } = value;
  if (!Number.isSafeInteger(id) || (id as number) <= 0) return null;
  if (typeof url !== "string" || url.trim().length === 0) return null;
  if (!Array.isArray(events) || !events.every((event) => typeof event === "string" && WEBHOOK_EVENTS.has(event))) return null;
  if (new Set(events).size !== events.length) return null;
  if (typeof active !== "boolean" || !isDateString(createdAt)) return null;
  if (!Array.isArray(deliveries) || deliveries.length > 10) return null;
  const parsedDeliveries = deliveries.map(parseDelivery);
  if (parsedDeliveries.some((delivery) => delivery === null)) return null;
  const ids = parsedDeliveries.map((delivery) => delivery!.id);
  if (new Set(ids).size !== ids.length) return null;
  return {
    id: id as number,
    url,
    events: events as string[],
    active,
    createdAt,
    deliveries: parsedDeliveries as WebhookDelivery[],
  };
}

export function parseWebhookListResponse(value: unknown): WebhookHook[] | null {
  if (!isRecord(value) || !Array.isArray(value.webhooks) || value.webhooks.length > 20) return null;
  const hooks = value.webhooks.map(parseHook);
  if (hooks.some((hook) => hook === null)) return null;
  const ids = hooks.map((hook) => hook!.id);
  if (new Set(ids).size !== ids.length) return null;
  return hooks as WebhookHook[];
}
