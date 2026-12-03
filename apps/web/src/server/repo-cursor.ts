import type { RepoListCursor } from "./api";

/** Encode an opaque, URL-safe repository list cursor. */
export function encodeRepoCursor(cursor: RepoListCursor): string {
  return Buffer.from(JSON.stringify(cursor)).toString("base64url");
}

/** Return null for malformed or stale cursors so a bad URL falls back to page one. */
export function parseRepoCursor(value: string | undefined): RepoListCursor | undefined {
  if (!value || value.length > 256 || !/^[A-Za-z0-9_-]+$/.test(value)) return undefined;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    if (!parsed || typeof parsed !== "object") return undefined;
    const candidate = parsed as { id?: unknown; updatedAt?: unknown };
    if (!Number.isSafeInteger(candidate.id) || (candidate.id as number) <= 0) return undefined;
    if (typeof candidate.updatedAt !== "string" || candidate.updatedAt.length > 64) return undefined;
    if (!Number.isFinite(Date.parse(candidate.updatedAt))) return undefined;
    return { id: candidate.id as number, updatedAt: candidate.updatedAt };
  } catch {
    return undefined;
  }
}
