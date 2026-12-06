"use client";

import { useEffect, useState } from "react";

export function PrStatusBadge({ org, repo, number, status }: {
  org: string;
  repo: string;
  number: number;
  status: "open" | "merged" | "closed";
}) {
  const [currentStatus, setCurrentStatus] = useState(status);

  useEffect(() => {
    setCurrentStatus(status);
  }, [number, status]);

  useEffect(() => {
    const onStatusChanged = (event: Event) => {
      const detail = (event as CustomEvent<{ org?: string; repo?: string; number?: number; status?: string }>).detail;
      if (detail?.org !== org || detail.repo !== repo || detail.number !== number) return;
      if (detail.status === "open" || detail.status === "merged" || detail.status === "closed") {
        setCurrentStatus(detail.status);
      }
    };
    window.addEventListener("forge:pull-status-changed", onStatusChanged);
    return () => window.removeEventListener("forge:pull-status-changed", onStatusChanged);
  }, [org, repo, number]);

  const color = currentStatus === "open" ? "text-[var(--purple)]" : currentStatus === "merged" ? "text-[var(--green)]" : "text-[var(--text-faint)]";
  const icon = currentStatus === "open" ? "●" : currentStatus === "merged" ? "✓" : "✕";
  return <span className={`pr-status-badge text-xs ${color}`}>{icon} {currentStatus}</span>;
}
