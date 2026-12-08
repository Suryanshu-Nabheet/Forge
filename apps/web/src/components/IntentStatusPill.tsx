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
  const statusMonitorRef = useRef<HTMLSpanElement | null>(null);
  statusVersionRef.current = statusVersion;

  useEffect(() => {
    const statusMonitor = statusMonitorRef.current;
    let active = true;
    let refreshInFlight = false;
    let refreshPending = false;
    let refreshSignalTimer: number | undefined;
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
      // Consume coalesced signals before starting a request. Signals that
      // arrive while it is in flight survive the response and trigger a
      // trailing read, since that response may have started before an update.
      refreshPending = false;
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
      if (refreshSignalTimer !== undefined) window.clearTimeout(refreshSignalTimer);
      // Debounce paired focus and visibility signals without dropping a real
      // refresh when the browser delivers them close together.
      refreshSignalTimer = window.setTimeout(() => {
        refreshSignalTimer = undefined;
        if (document.visibilityState === "visible") void refreshStatus();
      }, 75);
    };
    const onVisibilityChange = () => {
      if (document.visibilityState !== "visible") {
        if (refreshSignalTimer !== undefined) window.clearTimeout(refreshSignalTimer);
        refreshSignalTimer = undefined;
        return;
      }
      queueRefresh();
    };
    const onWindowFocus = () => { queueRefresh(); };
    window.addEventListener("forge:repo-issue-status-changed", onStatusChanged);
    window.addEventListener("focus", onWindowFocus);
    document.addEventListener("visibilitychange", onVisibilityChange);
    if (statusMonitor) statusMonitor.dataset.refreshReady = "true";
    return () => {
      if (statusMonitor) statusMonitor.dataset.refreshReady = "false";
      active = false;
      if (refreshSignalTimer !== undefined) window.clearTimeout(refreshSignalTimer);
      refreshAbort?.abort();
      window.removeEventListener("forge:repo-issue-status-changed", onStatusChanged);
      window.removeEventListener("focus", onWindowFocus);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [org, repo, number]);

  return (
    <span className={`intent-status-pill status-${currentStatus}`} ref={statusMonitorRef} data-refresh-ready="false">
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
