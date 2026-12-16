"use client";

// Intent page actions: draft an implementation plan / create a branch
// scaffold via fetch, with inline status + error display (no page-navigating
// form posts to JSON endpoints).

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";

export function PlanActionsClient({ org, repo, number, hasPlan, planState }: {
  org: string; repo: string; number: number; hasPlan: boolean; planState: string | null;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState<"plan" | "scaffold" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sessionExpired, setSessionExpired] = useState(false);
  const [canRetryPlanStatus, setCanRetryPlanStatus] = useState(false);
  const [notice, setNotice] = useState<string | null>(() => planState === "drafting" ? "Plan drafting is in progress." : null);
  const [refreshUntil, setRefreshUntil] = useState<number | null>(
    () => planState === "drafting" ? Date.now() + 120_000 : null,
  );
  const planButtonRef = useRef<HTMLButtonElement>(null);
  const scaffoldButtonRef = useRef<HTMLButtonElement>(null);
  const restoreFocusRef = useRef<"plan" | "scaffold" | null>(null);

  useEffect(() => {
    if (refreshUntil === null) return;
    let disposed = false;
    let checking = false;
    const checkPlan = async () => {
      if (disposed || checking) return;
      if (Date.now() >= refreshUntil) {
        setNotice(null);
        setError("Plan status is taking longer than expected. You can check again or return to this issue later.");
        setCanRetryPlanStatus(true);
        setRefreshUntil(null);
        return;
      }

      checking = true;
      try {
        const response = await fetch(`/api/${org}/${repo}/issues/${number}?planStatus=1`, {
          cache: "no-store",
          signal: AbortSignal.timeout(5_000),
        });
        const body: unknown = await response.json().catch(() => null);
        if (response.status === 401) {
          setSessionExpired(true);
          setNotice(null);
          setError("Your session ended. Sign in to check this issue's plan status.");
          setRefreshUntil(null);
          return;
        }
        if (response.ok && isRecord(body)) {
          if (body.planState === "ready") {
            setNotice("The implementation plan is ready.");
            setCanRetryPlanStatus(false);
            setRefreshUntil(null);
            router.refresh();
          } else if (body.planState === "failed") {
            setNotice(null);
            setError(typeof body.planError === "string" && body.planError.trim()
              ? body.planError
              : "Plan drafting failed. Please try again.");
            setCanRetryPlanStatus(false);
            setRefreshUntil(null);
            router.refresh();
          }
        }
      } catch {
        // A transient status read should not stop background plan refreshes.
      } finally {
        checking = false;
      }
    };
    const timer = window.setInterval(() => void checkPlan(), 2_000);
    return () => {
      disposed = true;
      window.clearInterval(timer);
    };
  }, [number, org, refreshUntil, repo, router]);

  useEffect(() => {
    if (busy !== null) return;
    const action = restoreFocusRef.current;
    if (action === null) return;
    restoreFocusRef.current = null;
    const button = action === "plan" ? planButtonRef.current : scaffoldButtonRef.current;
    if (button && !button.disabled && document.activeElement === document.body) button.focus();
  }, [busy]);

  async function run(action: "plan" | "scaffold") {
    const actionButton = action === "plan" ? planButtonRef : scaffoldButtonRef;
    if (document.activeElement === actionButton.current) restoreFocusRef.current = action;
    setBusy(action);
    setError(null);
    setCanRetryPlanStatus(false);
    setNotice(null);
    setRefreshUntil(null);
    try {
      const res = await fetch(`/api/${org}/${repo}/issues/${number}/${action}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      const body: unknown = await res.json().catch(() => null);
      const data = isRecord(body) ? body : null;
      if (res.status === 401) {
        setSessionExpired(true);
        setError(action === "plan"
          ? "Your session ended. The plan was not queued."
          : "Your session ended. No branch scaffold was created.");
        return;
      }
      if (!res.ok) {
        const message = data && typeof data.error === "string" ? data.error : `request failed (${res.status})`;
        throw new Error(message);
      }
      if (!data) throw new Error("The server returned an invalid response. Please try again.");

      if (action === "plan") {
        if (data.queued !== true || typeof data.jobId !== "number" || !Number.isSafeInteger(data.jobId) || data.jobId < 1) {
          throw new Error("The plan could not be queued. Please try again.");
        }
        setNotice("Plan queued — it appears on this page when ready.");
        setRefreshUntil(Date.now() + 120_000);
      } else {
        if (data.ok !== true) throw new Error("The server could not confirm the scaffold. Please try again.");
        if (typeof data.branch !== "string" || !data.branch.trim()) {
          throw new Error("The server did not return a branch name. Please try again.");
        }
        setNotice(data.existing === true
          ? `Branch already exists: ${data.branch}`
          : `Scaffold branch created: ${data.branch}`);
      }
      if (action === "scaffold") router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }

  const liveStatus = busy === "plan"
    ? "Drafting an implementation plan…"
    : busy === "scaffold"
      ? "Creating branch scaffold…"
      : notice;
  const actionsDisabled = busy !== null || refreshUntil !== null || sessionExpired;

  return (
    <div className="intent-plan-actions space-y-2">
      <div className="intent-plan-action-buttons flex gap-2">
        <button
          ref={planButtonRef}
          className="btn btn-primary"
          aria-label={hasPlan ? "Re-draft plan" : "Draft implementation plan"}
          aria-busy={busy === "plan" || refreshUntil !== null}
          disabled={actionsDisabled}
          onClick={() => run("plan")}
        >
          {busy === "plan" ? "⟳ Drafting plan…" : hasPlan ? "Re-draft plan" : "Draft implementation plan"}
        </button>
        <button
          ref={scaffoldButtonRef}
          className="btn"
          aria-label="Create branch scaffold"
          aria-busy={busy === "scaffold"}
          disabled={actionsDisabled}
          onClick={() => run("scaffold")}
        >
          {busy === "scaffold" ? "⟳ Creating scaffold…" : "Create branch scaffold"}
        </button>
      </div>
      <span className="sr-only" role="status" aria-live="polite" aria-atomic="true">{liveStatus}</span>
      {notice && <div className="text-[13px] text-[var(--green)]" aria-hidden="true">{notice}</div>}
      {error && (
        <div className="text-[13px] text-[var(--red)]" role="alert">
          {error}{sessionExpired && <> <a className="underline" href={`/login?next=${encodeURIComponent(`/${org}/${repo}/issues/${number}`)}`}>Sign in to continue</a></>}
          {canRetryPlanStatus && (
            <button
              type="button"
              className="ml-2 underline underline-offset-2"
              onClick={() => {
                setError(null);
                setNotice("Checking implementation-plan status…");
                setCanRetryPlanStatus(false);
                setRefreshUntil(Date.now() + 120_000);
              }}
            >
              Check plan status again
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
