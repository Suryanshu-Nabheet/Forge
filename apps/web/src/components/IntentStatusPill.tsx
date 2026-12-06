"use client";

import { useEffect, useState } from "react";
import { CircleDot } from "lucide-react";

export function IntentStatusPill({ org, repo, number, status, statusVersion }: {
  org: string;
  repo: string;
  number: number;
  status: string;
  statusVersion: string;
}) {
  const [optimisticStatus, setOptimisticStatus] = useState<{ status: string; baseVersion: string } | null>(null);
  const currentStatus = optimisticStatus?.baseVersion === statusVersion ? optimisticStatus.status : status;

  useEffect(() => {
    const onStatusChanged = (event: Event) => {
      const detail = (event as CustomEvent<{ org?: string; repo?: string; number?: number; status?: string }>).detail;
      if (detail?.org !== org || detail.repo !== repo || detail.number !== number || !detail.status) return;
      setOptimisticStatus({ status: detail.status, baseVersion: statusVersion });
    };
    window.addEventListener("forge:repo-issue-status-changed", onStatusChanged);
    return () => window.removeEventListener("forge:repo-issue-status-changed", onStatusChanged);
  }, [org, repo, number, statusVersion]);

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
