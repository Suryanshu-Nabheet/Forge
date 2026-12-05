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

export function LiveLogs({ org, repo, prNumber, initial, defaultOpen = false }: {
  org: string; repo: string; prNumber: number; initial: LogEvent[]; defaultOpen?: boolean;
}) {
  const [events, setEvents] = useState<LogEvent[]>(initial);
  const [live, setLive] = useState(false);
  const [open, setOpen] = useState(defaultOpen);
  const boxRef = useRef<HTMLDivElement>(null);
  const router = useRouter();

  useEffect(() => {
    const es = new EventSource(`/api/sse/${org}/${repo}/pr-${prNumber}`);
    let refreshTimer: ReturnType<typeof setTimeout> | undefined;
    const refreshPage = () => {
      if (refreshTimer) clearTimeout(refreshTimer);
      refreshTimer = setTimeout(() => router.refresh(), 250);
    };
    es.addEventListener("open", () => setLive(true));
    es.addEventListener("log", (ev) => {
      try {
        const data = JSON.parse((ev as MessageEvent).data) as { level: LogEvent["level"]; message: string };
        setEvents((prev) => [...prev.slice(-200), { id: Date.now() + Math.random(), level: data.level, message: data.message }]);
      } catch { /* malformed frame */ }
    });
    es.addEventListener("tick", () => { setLive(true); refreshPage(); });
    es.addEventListener("preview", refreshPage);
    es.onerror = () => setLive(false);
    return () => {
      es.close();
      if (refreshTimer) clearTimeout(refreshTimer);
    };
  }, [org, repo, prNumber, router]);

  useEffect(() => {
    if (open && boxRef.current) boxRef.current.scrollTo({ top: boxRef.current.scrollHeight });
  }, [events, open]);

  return (
    <details
      className="live-logs card"
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="live-logs-summary">
        <span className="live-logs-title">Build and job logs</span>
        <span className={`live-logs-status${live ? " is-live" : ""}`} aria-live="polite">
          {live ? "Live" : events.length > 0 ? `${events.length} events` : "Waiting for logs"}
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
