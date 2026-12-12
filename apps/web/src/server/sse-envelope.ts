export const MAX_SSE_ENVELOPE_BYTES = 64 * 1024;

export interface SseEnvelope {
  origin: number;
  channel: string;
  event: string;
  data: unknown;
}

export interface SerializedSseEnvelope {
  message: string;
  frame: string;
}

const EVENT_RE = /^[a-zA-Z0-9_.-]{1,64}$/;
const JOB_CHANNEL_RE = /^job-([1-9]\d{0,15})$/;
const PR_CHANNEL_RE = /^([a-z0-9][a-z0-9-]{0,38})\/([a-z0-9][a-z0-9_.-]{0,99})\/pr-([1-9]\d{0,15})$/;

export function isSseChannel(value: unknown): value is string {
  if (value === "pr-activity") return true;
  if (typeof value !== "string") return false;
  const job = JOB_CHANNEL_RE.exec(value);
  if (job) return Number.isSafeInteger(Number(job[1]));
  const pr = PR_CHANNEL_RE.exec(value);
  return !!pr && Number.isSafeInteger(Number(pr[3]));
}

function validEnvelope(value: unknown): value is SseEnvelope {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const envelope = value as Record<string, unknown>;
  const keys = Object.keys(envelope);
  return keys.length === 4
    && keys.every((key) => key === "origin" || key === "channel" || key === "event" || key === "data")
    && Number.isSafeInteger(envelope.origin)
    && (envelope.origin as number) > 0
    && isSseChannel(envelope.channel)
    && typeof envelope.event === "string"
    && EVENT_RE.test(envelope.event)
    && Object.hasOwn(envelope, "data");
}

export function serializeSseEnvelope(envelope: SseEnvelope): SerializedSseEnvelope | null {
  if (!validEnvelope(envelope)) return null;
  try {
    const dataJson = JSON.stringify(envelope.data);
    if (dataJson === undefined) return null;
    const message = JSON.stringify(envelope);
    if (Buffer.byteLength(message, "utf8") > MAX_SSE_ENVELOPE_BYTES) return null;
    return {
      message,
      frame: `event: ${envelope.event}\ndata: ${dataJson}\n\n`,
    };
  } catch {
    return null;
  }
}

export function parseSseEnvelope(message: unknown): SseEnvelope | null {
  if (typeof message !== "string" || Buffer.byteLength(message, "utf8") > MAX_SSE_ENVELOPE_BYTES) return null;
  try {
    const value: unknown = JSON.parse(message);
    return validEnvelope(value) ? value : null;
  } catch {
    return null;
  }
}

export function formatSseFrame(envelope: SseEnvelope): string | null {
  const dataJson = JSON.stringify(envelope.data);
  if (dataJson === undefined) return null;
  return `event: ${envelope.event}\ndata: ${dataJson}\n\n`;
}
