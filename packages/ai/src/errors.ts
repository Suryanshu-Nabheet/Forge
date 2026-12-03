import { aiProviderTimeoutMs } from "./config";

function errorDetails(error: unknown): { name: string; message: string; status: number | null } {
  if (!error || typeof error !== "object") return { name: "", message: String(error), status: null };
  const value = error as { name?: unknown; message?: unknown; status?: unknown; statusCode?: unknown };
  const status = Number(value.status ?? value.statusCode);
  return {
    name: typeof value.name === "string" ? value.name : "",
    message: typeof value.message === "string" ? value.message : "",
    status: Number.isSafeInteger(status) ? status : null,
  };
}

export function isAiProviderTimeout(error: unknown): boolean {
  const { name, message } = errorDetails(error);
  return /timeout|timed out|abort/i.test(name) || /timeout|timed out|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT/i.test(message);
}

export function isAiProviderRateLimit(error: unknown): boolean {
  const { status, message } = errorDetails(error);
  return status === 429 || /status\s+429|rate.?limit/i.test(message);
}

export function aiProviderFailureMessage(error: unknown, operation: string): string {
  if (isAiProviderTimeout(error)) return `${operation} timed out after ${Math.ceil(aiProviderTimeoutMs() / 1000)} seconds. Please retry.`;
  if (isAiProviderRateLimit(error)) return `${operation} is being rate-limited by the AI provider. Please retry shortly.`;
  return `${operation} is temporarily unavailable. Please retry shortly.`;
}
