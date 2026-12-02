/** Return a same-origin path after authentication; reject absolute and protocol-relative URLs. */
export function safePostLoginPath(next: string | null, origin: string): string {
  if (!next || !next.startsWith("/") || next.startsWith("//")) return "/";
  try {
    const base = new URL(origin);
    const target = new URL(next, base);
    if (target.origin !== base.origin) return "/";
    return `${target.pathname}${target.search}${target.hash}`;
  } catch {
    return "/";
  }
}
