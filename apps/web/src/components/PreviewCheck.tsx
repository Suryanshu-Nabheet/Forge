"use client";

import { useEffect, useState } from "react";

interface PreviewCheckProps {
  status: string;
  adapter: string;
  commitSha: string;
  durationMs: number | null;
  url: string | null;
  expiresAt: string | null;
  pullRequestStatus: string;
}

export function PreviewCheck({
  status,
  adapter,
  commitSha,
  durationMs,
  url,
  expiresAt,
  pullRequestStatus,
}: PreviewCheckProps) {
  const [expiredPreviewKey, setExpiredPreviewKey] = useState<string | null>(null);
  const expiryKey = url && expiresAt ? `${url}\n${expiresAt}` : null;

  useEffect(() => {
    if (status !== "running" || !expiryKey || !expiresAt) return;
    const expiry = Date.parse(expiresAt);
    if (!Number.isFinite(expiry)) return;

    let timer: ReturnType<typeof setTimeout> | undefined;
    const refreshExpiry = () => {
      if (timer) clearTimeout(timer);
      const remaining = expiry - Date.now();
      if (remaining <= 0) {
        setExpiredPreviewKey(expiryKey);
        return;
      }
      timer = setTimeout(refreshExpiry, Math.min(remaining, 2_147_000_000));
    };

    refreshExpiry();
    window.addEventListener("focus", refreshExpiry);
    document.addEventListener("visibilitychange", refreshExpiry);
    return () => {
      if (timer) clearTimeout(timer);
      window.removeEventListener("focus", refreshExpiry);
      document.removeEventListener("visibilitychange", refreshExpiry);
    };
  }, [expiresAt, expiryKey, status]);

  const isExpired = expiredPreviewKey === expiryKey && status === "running" && Boolean(expiryKey);
  const currentStatus = isExpired ? "exited" : status;
  const currentUrl = isExpired ? null : url;

  return (
    <div className="pr-check-row">
      <span className={`pr-check-build-icon is-${currentStatus}`} aria-hidden="true">
        {currentStatus === "succeeded" || currentStatus === "running" ? "✓" : currentStatus === "failed" ? "×" : "·"}
      </span>
      <div className="pr-check-copy">
        <div className="pr-check-heading">
          <strong>{currentUrl ? "Live preview" : status === "building" ? "Preview build" : "Build check"}</strong>
          <PreviewStatus status={currentStatus} adapter={adapter} />
          <span className="pr-check-metadata">{commitSha.slice(0, 7)}</span>
          {durationMs !== null && <span className="pr-check-metadata">{(durationMs / 1000).toFixed(1)}s</span>}
        </div>
        {currentUrl ? (
          <p className="pr-check-description">
            <a href={currentUrl} target="_blank" rel="noreferrer">Open live preview</a>
            {expiresAt && <span> · Expires {new Date(expiresAt).toLocaleTimeString()}</span>}
          </p>
        ) : isExpired ? (
          <p className="pr-check-description">This live preview has expired.</p>
        ) : status === "exited" && expiresAt ? (
          <p className="pr-check-description">This live preview has expired.</p>
        ) : status === "exited" && pullRequestStatus !== "open" ? (
          <p className="pr-check-description">The live preview stopped when this pull request closed.</p>
        ) : status === "exited" ? (
          <p className="pr-check-description">This live preview is no longer running.</p>
        ) : status === "building" ? (
          <p className="pr-check-description">The build is running in an isolated preview environment.</p>
        ) : status === "failed" ? (
          <p className="pr-check-description">The build or app startup failed. See the logs below.</p>
        ) : (
          <p className="pr-check-description">This commit has a build check but no live start script.</p>
        )}
      </div>
    </div>
  );
}

function PreviewStatus({ status, adapter }: { status: string; adapter: string }) {
  const map: Record<string, string> = {
    queued: "text-[var(--text-faint)]",
    building: "text-[var(--yellow)]",
    running: "text-[var(--green)]",
    succeeded: "text-[var(--green)]",
    failed: "text-[var(--red)]",
    exited: "text-[var(--text-faint)]",
  };
  return (
    <span className={`text-xs ${map[status] ?? ""}`} aria-live="polite" aria-atomic="true">
      {status === "building" ? "⟳" : status === "running" ? "●" : status === "succeeded" ? "✓" : status === "failed" ? "✕" : "○"} {status} ({adapter})
    </span>
  );
}
