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

const MAX_VISIBLE_LOG_EVENTS = 1_000;

function isLogEvent(value: unknown): value is LogEvent {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  const id = candidate.id;
  const level = candidate.level;
  const message = candidate.message;
  return typeof id === "number" && Number.isSafeInteger(id) && id > 0
    && (level === "info" || level === "warn" || level === "error")
    && typeof message === "string";
}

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

export function LiveLogs({ org, repo, prNumber, initial, initialBefore, initialHasOlder, defaultOpen = false }: {
  org: string;
  repo: string;
  prNumber: number;
  initial: LogEvent[];
  initialBefore: number | null;
  initialHasOlder: boolean;
  defaultOpen?: boolean;
}) {
  const [events, setEvents] = useState<LogEvent[]>(() => mergeLogEvents([], initial));
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>("connecting");
  const [open, setOpen] = useState(defaultOpen);
  const [olderCursor, setOlderCursor] = useState(initialBefore);
  const [hasOlder, setHasOlder] = useState(initialHasOlder);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [olderError, setOlderError] = useState(false);
  const hasLoadedOlderRef = useRef(false);
  const olderRequestRef = useRef<AbortController | null>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const router = useRouter();

  const loadOlder = async () => {
    if (olderCursor === null || loadingOlder || olderRequestRef.current || events.length >= MAX_VISIBLE_LOG_EVENTS) return;
    const controller = new AbortController();
    olderRequestRef.current = controller;
    setLoadingOlder(true);
    setOlderError(false);
    try {
      const response = await fetch(`/api/${org}/${repo}/pulls/${prNumber}/logs?before=${olderCursor}`, {
        cache: "no-store",
        signal: controller.signal,
      });
      if (!response.ok) throw new Error("older log request failed");
      const payload: unknown = await response.json();
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error("invalid older log response");
      const page = payload as Record<string, unknown>;
      if (!Array.isArray(page.events) || typeof page.hasOlder !== "boolean") throw new Error("invalid older log response");
      if (controller.signal.aborted || olderRequestRef.current !== controller) return;
      const older = page.events.filter(isLogEvent);
      setEvents((previous) => mergeLogEvents(previous, older));
      setHasOlder(page.hasOlder);
      setOlderCursor(typeof page.before === "number" && Number.isSafeInteger(page.before) && page.before > 0 ? page.before : null);
      hasLoadedOlderRef.current = true;
    } catch {
      if (!controller.signal.aborted && olderRequestRef.current === controller) setOlderError(true);
    } finally {
      if (olderRequestRef.current === controller) {
        olderRequestRef.current = null;
        if (!controller.signal.aborted) setLoadingOlder(false);
      }
    }
  };

  useEffect(() => () => {
    olderRequestRef.current?.abort();
    olderRequestRef.current = null;
  }, [org, repo, prNumber]);

  useEffect(() => {
    setEvents((previous) => mergeLogEvents(previous, initial));
  }, [initial]);

  useEffect(() => {
    const es = new EventSource(`/api/sse/${org}/${repo}/pr-${prNumber}`);
    let hasConnected = false;
    let refreshTimer: ReturnType<typeof setTimeout> | undefined;
    const replayLogs = async () => {
      try {
        const response = await fetch(`/api/${org}/${repo}/pulls/${prNumber}/logs`, { cache: "no-store" });
        if (!response.ok) return;
        const payload: unknown = await response.json();
        if (!payload || typeof payload !== "object" || Array.isArray(payload)) return;
        const rows = (payload as Record<string, unknown>).events;
        if (!Array.isArray(rows)) return;
        const recovered = rows.filter(isLogEvent);
        setEvents((previous) => mergeLogEvents(previous, recovered));
        const page = payload as Record<string, unknown>;
        if (!hasLoadedOlderRef.current && typeof page.hasOlder === "boolean") {
          setHasOlder(page.hasOlder);
          setOlderCursor(typeof page.before === "number" && Number.isSafeInteger(page.before) && page.before > 0 ? page.before : null);
        }
      } catch { /* the next reconnect or heartbeat will retry */ }
    };
    const refreshPage = () => {
      if (refreshTimer) clearTimeout(refreshTimer);
      refreshTimer = setTimeout(() => router.refresh(), 250);
    };
    es.addEventListener("open", () => {
      const isReconnect = hasConnected;
      hasConnected = true;
      setConnectionStatus("live");
      if (isReconnect) void replayLogs();
    });
    es.addEventListener("log", (ev) => {
      try {
        const data = JSON.parse((ev as MessageEvent).data) as unknown;
        if (!isLogEvent(data)) {
          void replayLogs();
          return;
        }
        setEvents((previous) => mergeLogEvents(previous, [data]));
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
        <span
          className={`live-logs-status${connectionStatus === "live" ? " is-live" : ""}`}
          role="status"
          aria-live="polite"
          aria-atomic="true"
        >
          {statusText}{events.length > 0 && <span aria-hidden="true"> · {events.length} events</span>}
        </span>
      </summary>
      <div className="live-logs-content">
        {hasOlder && events.length >= MAX_VISIBLE_LOG_EVENTS ? (
          <p className="px-4 pt-3 text-xs text-[var(--text-faint)]" role="status">Showing the 1,000 event display limit. Narrow the run to view a smaller log history.</p>
        ) : (hasOlder || olderError) && (
          <div className="px-4 pt-3">
            <button type="button" className="btn" onClick={() => void loadOlder()} disabled={loadingOlder}>
              {loadingOlder ? "Loading older logs…" : olderError ? "Retry loading older logs" : "Load older logs"}
            </button>
            {olderError && <p className="mt-2 text-xs text-[var(--red)]" role="alert">Could not load older logs. Try again.</p>}
          </div>
        )}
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
