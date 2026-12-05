const MAX_AUTH_BODY_BYTES = 16 * 1024;

export type AuthPayloadResult =
  | { ok: true; payload: Record<string, unknown> }
  | { ok: false; status: 400 | 413 };

/** Read a small JSON auth payload without buffering an unbounded request body. */
export async function readAuthPayload(request: Request): Promise<AuthPayloadResult> {
  const contentLength = request.headers.get("content-length");
  if (contentLength !== null) {
    if (!/^\d+$/.test(contentLength)) return { ok: false, status: 400 };
    if (Number(contentLength) > MAX_AUTH_BODY_BYTES) return { ok: false, status: 413 };
  }

  if (!request.body) return { ok: false, status: 400 };

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_AUTH_BODY_BYTES) {
        await reader.cancel().catch(() => {});
        return { ok: false, status: 413 };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, status: 400 };
  }

  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  try {
    const payload: unknown = JSON.parse(new TextDecoder().decode(bytes));
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return { ok: false, status: 400 };
    }
    return { ok: true, payload: payload as Record<string, unknown> };
  } catch {
    return { ok: false, status: 400 };
  }
}
