"use client";

// Live build-log viewer for a PR: SSE stream from /api/sse/pr-<number>,
// seeded with the initial events rendered server-side.

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";

export interface LogEvent {
  id: number;
  level: "info" | "warn" | "error";
  message: string;
}

const MAX_VISIBLE_LOG_EVENTS = 200;

type ConnectionStatus = "connecting" | "live" | "reconnecting" | "disconnected";

function mergeLogEvents(current: LogEvent[], incoming: LogEvent[]): LogEvent[] {
  const byId = new Map<number, LogEvent>();
  for (const event of [...current, ...incoming]) {
    if (Number.isSafeInteger(event.id) && event.id > 0) byId.set(event.id, event);
  }
  return [...byId.values()]
    .sort((left, right) => left.id - right.id)
    .slice(-MAX_VISIBLE_LOG_EVENTS);
}

export function LiveLogs({ org, repo, prNumber, initial, defaultOpen = false }: {
  org: string; repo: string; prNumber: number; initial: LogEvent[]; defaultOpen?: boolean;
}) {
  const [events, setEvents] = useState<LogEvent[]>(() => mergeLogEvents([], initial));
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>("connecting");
  const [open, setOpen] = useState(defaultOpen);
  const boxRef = useRef<HTMLDivElement>(null);
  const router = useRouter();

  useEffect(() => {
    setEvents((previous) => mergeLogEvents(previous, initial));
  }, [initial]);

  useEffect(() => {
    const es = new EventSource(`/api/sse/${org}/${repo}/pr-${prNumber}`);
    let hasConnected = false;
    let refreshTimer: ReturnType<typeof setTimeout> | undefined;
    const refreshPage = () => {
      if (refreshTimer) clearTimeout(refreshTimer);
      refreshTimer = setTimeout(() => router.refresh(), 250);
    };
    es.addEventListener("open", () => {
      const isReconnect = hasConnected;
      hasConnected = true;
      setConnectionStatus("live");
      if (isReconnect) refreshPage();
    });
    es.addEventListener("log", (ev) => {
      try {
        const data = JSON.parse((ev as MessageEvent).data) as Record<string, unknown>;
        if (
          typeof data.id !== "number" ||
          !Number.isSafeInteger(data.id) ||
          data.id <= 0 ||
          (data.level !== "info" && data.level !== "warn" && data.level !== "error") ||
          typeof data.message !== "string"
        ) {
          refreshPage();
          return;
        }
        setEvents((previous) => mergeLogEvents(previous, [{
          id: data.id,
          level: data.level,
          message: data.message,
        }]));
      } catch { /* malformed frame */ }
    });
    es.addEventListener("tick", () => {
      hasConnected = true;
      setConnectionStatus("live");
      refreshPage();
    });
    es.addEventListener("preview", refreshPage);
    es.onerror = () => {
      setConnectionStatus(es.readyState === EventSource.CLOSED
        ? "disconnected"
        : hasConnected ? "reconnecting" : "connecting");
    };
    return () => {
      es.close();
      if (refreshTimer) clearTimeout(refreshTimer);
    };
  }, [org, repo, prNumber, router]);

  useEffect(() => {
    if (open && boxRef.current) boxRef.current.scrollTo({ top: boxRef.current.scrollHeight });
  }, [events, open]);

  const statusText = {
    connecting: "Connecting…",
    live: "Live",
    reconnecting: "Reconnecting…",
    disconnected: "Disconnected",
  }[connectionStatus];

  return (
    <details
      className="live-logs card"
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="live-logs-summary">
        <span className="live-logs-title">Build and job logs</span>
        <span className={`live-logs-status${connectionStatus === "live" ? " is-live" : ""}`} aria-live="polite">
          {statusText}{events.length > 0 ? ` · ${events.length} events` : ""}
        </span>
      </summary>
      <div className="live-logs-content">
        {events.length === 0 ? (
          <p className="live-logs-empty" role="status">No build logs yet. They will appear here when a job starts.</p>
        ) : (
          <div ref={boxRef} role="log" aria-label="Build and job logs" aria-live="polite" className="live-logs-output">
            {events.map((e) => (
              <div key={e.id} className={e.level === "error" ? "text-[var(--red)]" : e.level === "warn" ? "text-[var(--yellow)]" : ""}>
                {e.message}
              </div>
            ))}
          </div>
        )}
      </div>
    </details>
  );
}
