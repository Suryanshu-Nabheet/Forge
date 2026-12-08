"use client";

import { useEffect, useRef, useState } from "react";
import { CircleDot } from "lucide-react";

export function IntentStatusPill({ org, repo, number, status, statusVersion }: {
  org: string;
  repo: string;
  number: number;
  status: string;
  statusVersion: string;
}) {
  const [optimisticStatus, setOptimisticStatus] = useState<{ status: string; baseVersion: string } | null>(null);
  const [remoteStatus, setRemoteStatus] = useState<{ status: string; updatedAt: string } | null>(null);
  const currentStatus = optimisticStatus?.baseVersion === statusVersion
    ? optimisticStatus.status
    : remoteStatus && Date.parse(remoteStatus.updatedAt) > Date.parse(statusVersion)
      ? remoteStatus.status
      : status;
  const currentStatusRef = useRef(currentStatus);
  currentStatusRef.current = currentStatus;
  const statusVersionRef = useRef(statusVersion);
  statusVersionRef.current = statusVersion;

  useEffect(() => {
    let active = true;
    let lastRefresh = 0;
    let refreshTimer: number | null = null;
    let refreshInFlight = false;
    let refreshPending = false;
    let lastRefreshSignalAt = 0;
    let refreshAbort: AbortController | null = null;
    const onStatusChanged = (event: Event) => {
      const detail = (event as CustomEvent<{ org?: string; repo?: string; number?: number; status?: string }>).detail;
      if (detail?.org !== org || detail.repo !== repo || detail.number !== number || !detail.status) return;
      setOptimisticStatus({ status: detail.status, baseVersion: statusVersionRef.current });
    };

    const refreshStatus = async () => {
      if (document.visibilityState !== "visible") return;
      if (refreshInFlight) {
        refreshPending = true;
        return;
      }
      const now = Date.now();
      const wait = 1000 - (now - lastRefresh);
      if (wait > 0) {
        if (refreshTimer === null) {
          refreshTimer = window.setTimeout(() => {
            refreshTimer = null;
            void refreshStatus();
          }, wait);
        } else {
          // Preserve a second focus/visibility signal that arrived during
          // the cooldown. If the scheduled request fails, retry it once.
          refreshPending = true;
        }
        return;
      }
      // Consume signals that were coalesced before this request. Signals that
      // arrive while it is in flight must survive its response and trigger a
      // trailing read, since that response may have started before the update.
      refreshPending = false;
      lastRefresh = now;
      refreshInFlight = true;
      const controller = new AbortController();
      refreshAbort = controller;
      const timeout = window.setTimeout(() => controller.abort(), 3_000);
      try {
        const response = await fetch(`/api/${org}/${repo}/issues/${number}`, { cache: "no-store", signal: controller.signal });
        const data = await response.json().catch(() => ({})) as { status?: string; updatedAt?: string };
        if (!active || !response.ok || typeof data.status !== "string" || typeof data.updatedAt !== "string" || !Number.isFinite(Date.parse(data.updatedAt))) return;
        setRemoteStatus({ status: data.status, updatedAt: data.updatedAt });
        const previousStatus = currentStatusRef.current;
        if (previousStatus === data.status) return;
        window.dispatchEvent(new CustomEvent("forge:repo-issue-status-changed", {
          detail: { org, repo, number, previousStatus, status: data.status },
        }));
        const wasOpen = previousStatus === "open";
        const isOpen = data.status === "open";
        if (wasOpen !== isOpen) {
          window.dispatchEvent(new CustomEvent("forge:repo-issue-count-changed", {
            detail: { org, repo, delta: isOpen ? 1 : -1 },
          }));
        }
      } catch {
        // Keep the last known status and retry a queued refresh or the next
        // visibility change; a stalled request must not block status updates.
      } finally {
        window.clearTimeout(timeout);
        if (refreshAbort === controller) refreshAbort = null;
        refreshInFlight = false;
        if (active && refreshPending) {
          refreshPending = false;
          void refreshStatus();
        }
      }
    };
    const queueRefresh = () => {
      if (document.visibilityState !== "visible") return;
      const now = Date.now();
      // Browsers commonly emit focus and visibilitychange together for one
      // tab return. Treat that pair as one refresh signal.
      if (now - lastRefreshSignalAt < 100) return;
      lastRefreshSignalAt = now;
      void refreshStatus();
    };
    const onVisibilityChange = () => {
      if (document.visibilityState !== "visible") {
        lastRefreshSignalAt = 0;
        if (refreshTimer !== null) window.clearTimeout(refreshTimer);
        refreshTimer = null;
        return;
      }
      queueRefresh();
    };
    const onWindowFocus = () => { queueRefresh(); };
    window.addEventListener("forge:repo-issue-status-changed", onStatusChanged);
    window.addEventListener("focus", onWindowFocus);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      active = false;
      if (refreshTimer !== null) window.clearTimeout(refreshTimer);
      refreshAbort?.abort();
      window.removeEventListener("forge:repo-issue-status-changed", onStatusChanged);
      window.removeEventListener("focus", onWindowFocus);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [org, repo, number]);

  return (
    <span className={`intent-status-pill status-${currentStatus}`}>
      <CircleDot size={12} aria-hidden="true" />{statusLabel(currentStatus)}
    </span>
  );
}

function statusLabel(status: string): string {
  const labels: Record<string, string> = {
    open: "Open",
    in_progress: "In progress",
    in_review: "In review",
    merge_ready: "Ready to merge",
    done: "Done",
    closed: "Closed",
  };
  return labels[status] ?? status.replaceAll("_", " ");
}
