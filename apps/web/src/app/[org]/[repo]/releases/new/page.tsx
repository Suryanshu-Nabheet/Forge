"use client";

// /[org]/[repo]/releases/new — create a release: tag + target + notes.

import { useState, type FormEvent } from "react";
import { useParams, useRouter } from "next/navigation";

export default function NewReleasePage() {
  const { org: orgSlug, repo: repoName } = useParams<{ org: string; repo: string }>();
  const router = useRouter();
  const [tagName, setTagName] = useState("");
  const [name, setName] = useState("");
  const [targetRef, setTargetRef] = useState("");
  const [notes, setNotes] = useState("");
  const [prerelease, setPrerelease] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!tagName.trim() || busy) return;
    setBusy(true);
    setError(null);
    let navigationStarted = false;
    try {
      const res = await fetch(`/api/${orgSlug}/${repoName}/releases`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          tagName: tagName.trim(),
          name: name.trim() || tagName.trim(),
          notes: notes.trim() || undefined,
          targetRef: targetRef.trim() || undefined,
          prerelease,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) throw new Error(data.error ?? `Could not publish release (${res.status}).`);
      navigationStarted = true;
      const releasePath = `/${orgSlug}/${repoName}/releases`;
      router.push(releasePath);
      // A stale RSC refresh can cancel the client navigation after a replayed
      // release succeeds. Recover with a document navigation if the URL did
      // not move after the client transition has had time to settle.
      window.setTimeout(() => {
        if (window.location.pathname !== releasePath) window.location.assign(releasePath);
      }, 2_000);
    } catch (e) {
      setError(e instanceof TypeError
        ? "Could not publish this release. Check your connection and try again."
        : e instanceof Error ? e.message : "Could not publish this release. Check your connection and try again.");
    } finally {
      if (!navigationStarted) setBusy(false);
    }
  }

  return (
    <div className="max-w-xl">
      <h1 className="text-lg font-semibold mb-4">New release</h1>
      <form className="card min-w-0 p-5 space-y-4" onSubmit={(event) => void submit(event)} aria-busy={busy}>
        <div className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2">
          <label className="flex-1">
            <div className="text-xs text-[var(--text-dim)] mb-1">Tag</div>
            <input className="input mono" value={tagName} onChange={(e) => { setTagName(e.target.value); setError(null); }}
              placeholder="v1.0.0" required />
          </label>
          <label className="flex-1">
            <div className="text-xs text-[var(--text-dim)] mb-1">Target (branch or sha, default: main)</div>
            <input className="input mono" value={targetRef} onChange={(e) => { setTargetRef(e.target.value); setError(null); }}
              placeholder="main" />
          </label>
        </div>
        <label className="block">
          <div className="text-xs text-[var(--text-dim)] mb-1">Release title</div>
          <input className="input" value={name} onChange={(e) => { setName(e.target.value); setError(null); }}
            placeholder="Version 1.0 — first stable" />
        </label>
        <label className="block">
          <div className="text-xs text-[var(--text-dim)] mb-1">Notes (Markdown)</div>
          <textarea className="input" rows={6} value={notes} onChange={(e) => { setNotes(e.target.value); setError(null); }}
            placeholder={"## Changes\n- …\n\n## Fixes\n- …"} />
        </label>
        <label className="flex items-center gap-2 text-[13px] text-[var(--text-dim)] cursor-pointer">
          <input type="checkbox" checked={prerelease} onChange={(e) => { setPrerelease(e.target.checked); setError(null); }}
            className="accent-[var(--accent)]" />
          pre-release
        </label>
        {error && <div className="new-release-error text-[13px] text-[var(--red)]" role="alert">{error}</div>}
        <button className="btn btn-primary" type="submit" disabled={busy || !tagName.trim()}>
          {busy ? "Publishing…" : "Publish release"}
        </button>
      </form>
    </div>
  );
}
