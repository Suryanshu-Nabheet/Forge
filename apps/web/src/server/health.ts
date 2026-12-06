export interface ProbeResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

function probeResponse(status: number, contentType: string, body: string, retryAfter?: string): ProbeResponse {
  return {
    status,
    headers: {
      "Content-Type": contentType,
      "Cache-Control": "no-store",
      ...(retryAfter ? { "Retry-After": retryAfter } : {}),
    },
    body,
  };
}

export function livenessResponse(draining: boolean): ProbeResponse {
  return draining
    ? probeResponse(503, "text/plain", "draining", "30")
    : probeResponse(200, "text/plain", "ok");
}

export async function readinessResponse({
  draining,
  pid,
  checkDatabase,
  onFailure = () => {},
}: {
  draining: boolean;
  pid: number;
  checkDatabase: () => Promise<unknown>;
  onFailure?: (error: unknown) => void;
}): Promise<ProbeResponse> {
  if (draining) {
    return probeResponse(503, "application/json", JSON.stringify({ ok: false, db: false, draining: true }), "30");
  }

  try {
    await checkDatabase();
    return probeResponse(200, "application/json", JSON.stringify({ ok: true, db: true, pid }));
  } catch (error) {
    try {
      onFailure(error);
    } catch {
      // Probe output remains available even if an optional logger fails.
    }
    return probeResponse(503, "application/json", JSON.stringify({ ok: false, db: false, error: "database unavailable" }), "5");
  }
}
