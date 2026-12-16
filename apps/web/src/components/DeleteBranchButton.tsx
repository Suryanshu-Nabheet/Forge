"use client";

// Branch deletion with confirmation; posts to the branches API and
// refreshes. Protected branches are rejected server-side too.

import { useState } from "react";
import { useRouter } from "next/navigation";

export function DeleteBranchButton({ org, repo, branch, commitSha }: { org: string; repo: string; branch: string; commitSha: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sessionExpired, setSessionExpired] = useState(false);
  const [expectedSha, setExpectedSha] = useState(commitSha);

  async function del() {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/${org}/${repo}/branches`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "delete", branch, expectedSha }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string; currentSha?: string };
      if (res.status === 401) {
        setSessionExpired(true);
        throw new Error("Your session ended. This branch was not deleted.");
      }
      if (res.status === 409 && data.currentSha && /^(?:[a-f\d]{40}|[a-f\d]{64})$/i.test(data.currentSha)) {
        setExpectedSha(data.currentSha);
        router.refresh();
        throw new Error(`${data.error ?? "branch tip changed"}. Latest tip: ${data.currentSha.slice(0, 7)}. Review it and confirm again.`);
      }
      if (!res.ok) throw new Error(data.error ?? `failed (${res.status})`);
      router.refresh();
      const pageUrl = window.location.href;
      window.setTimeout(() => {
        if (window.location.href !== pageUrl) return;
        const branchStillVisible = Array.from(document.querySelectorAll<HTMLElement>(".branch-list-row"))
          .some((row) => row.dataset.branchName === branch);
        if (branchStillVisible) window.location.reload();
      }, 2_000);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
      setConfirming(false);
    }
  }

  return (
    <span className="inline-flex items-center gap-1.5">
      {error && (
        <span className="text-[11px] text-[var(--red)]" role="alert">
          {error}{sessionExpired && <> <a className="underline" href={`/login?next=${encodeURIComponent(`/${org}/${repo}/branches`)}`}>Sign in to continue</a></>}
        </span>
      )}
      {confirming ? (
        <>
          <button type="button" className="btn px-2 py-0.5 text-xs" disabled={busy || sessionExpired} onClick={() => setConfirming(false)}>Cancel</button>
          <button type="button" className="btn px-2 py-0.5 text-xs" disabled={busy || sessionExpired}
            style={{ borderColor: "var(--red)", color: "var(--red)" }} onClick={() => void del()}>
            {busy ? "Deleting…" : "Confirm delete"}
          </button>
        </>
      ) : (
        <button type="button" className="btn px-2 py-0.5 text-xs" disabled={busy || sessionExpired}
          style={{ borderColor: "var(--red)", color: "var(--red)" }}
          onClick={() => { setError(null); setConfirming(true); }}>Delete</button>
      )}
    </span>
  );
}
