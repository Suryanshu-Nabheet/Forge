"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";

interface ReleaseActionsProps {
  org: string;
  repo: string;
  tagName: string;
  name: string;
  notes: string | null;
  prerelease: boolean;
}

export function ReleaseActions({ org, repo, tagName, name: initialName, notes: initialNotes, prerelease: initialPrerelease }: ReleaseActionsProps) {
  const router = useRouter();
  const [editing, setEditing] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState(initialName);
  const [notes, setNotes] = useState(initialNotes ?? "");
  const [prerelease, setPrerelease] = useState(initialPrerelease);
  const endpoint = `/api/${encodeURIComponent(org)}/${encodeURIComponent(repo)}/releases/${encodeURIComponent(tagName)}`;

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const response = await fetch(endpoint, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, notes, prerelease }),
      });
      const data = await response.json().catch(() => ({})) as { error?: string };
      if (!response.ok) throw new Error(data.error ?? `Could not update release (${response.status}).`);
      setEditing(false);
      router.refresh();
    } catch (cause) {
      setError(cause instanceof TypeError
        ? "Could not update this release. Check your connection and try again."
        : cause instanceof Error ? cause.message : "Could not update this release. Check your connection and try again.");
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const response = await fetch(endpoint, { method: "DELETE" });
      const data = await response.json().catch(() => ({})) as { error?: string };
      if (!response.ok) throw new Error(data.error ?? `Could not delete release (${response.status}).`);
      setConfirming(false);
      router.refresh();
    } catch (cause) {
      setError(cause instanceof TypeError
        ? "Could not delete this release. Check your connection and try again."
        : cause instanceof Error ? cause.message : "Could not delete this release. Check your connection and try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="release-actions mt-3 border-t border-[var(--border)] pt-3">
      {!editing && !confirming && (
        <div className="flex flex-wrap items-center gap-2">
          <button className="btn text-xs" type="button" onClick={() => { setError(null); setEditing(true); }}
            aria-label={`Edit release ${tagName}`}>
            Edit release
          </button>
          <button className="btn text-xs" style={{ borderColor: "var(--red)", color: "var(--red)" }} type="button"
            onClick={() => { setError(null); setConfirming(true); }}
            aria-label={`Delete release ${tagName}`}>
            Delete release
          </button>
        </div>
      )}

      {editing && (
        <form className="space-y-3" onSubmit={(event) => void save(event)} aria-busy={busy}>
          <label className="block text-xs text-[var(--text-dim)]">
            Release title
            <input className="input mt-1" value={name} maxLength={200} required disabled={busy}
              onChange={(event) => { setName(event.target.value); setError(null); }} />
          </label>
          <label className="block text-xs text-[var(--text-dim)]">
            Release notes
            <textarea className="input mt-1" rows={5} maxLength={100_000} value={notes} disabled={busy}
              onChange={(event) => { setNotes(event.target.value); setError(null); }} />
          </label>
          <label className="flex items-center gap-2 text-[13px] text-[var(--text-dim)] cursor-pointer">
            <input type="checkbox" checked={prerelease} disabled={busy} onChange={(event) => { setPrerelease(event.target.checked); setError(null); }}
              className="accent-[var(--accent)]" />
            Pre-release
          </label>
          {error && <p className="text-[13px] text-[var(--red)]" role="alert">{error}</p>}
          <div className="flex flex-wrap gap-2">
            <button className="btn btn-primary text-xs" type="submit" disabled={busy || !name.trim()}>
              {busy ? "Saving…" : "Save release"}
            </button>
            <button className="btn text-xs" type="button" disabled={busy} onClick={() => {
              setEditing(false);
              setError(null);
              setName(initialName);
              setNotes(initialNotes ?? "");
              setPrerelease(initialPrerelease);
            }}>
              Cancel edit
            </button>
          </div>
        </form>
      )}

      {confirming && (
        <div className="space-y-2" role="group" aria-label={`Confirm deletion of ${tagName}`} aria-busy={busy}>
          <p className="text-[13px]">Delete release <span className="mono">{tagName}</span> and its Git tag?</p>
          {error && <p className="text-[13px] text-[var(--red)]" role="alert">{error}</p>}
          <div className="flex flex-wrap gap-2">
            <button className="btn text-xs" style={{ borderColor: "var(--red)", color: "var(--red)" }}
              type="button" disabled={busy} onClick={() => void remove()}>
              {busy ? "Deleting…" : "Confirm delete release"}
            </button>
            <button className="btn text-xs" type="button" disabled={busy} onClick={() => { setConfirming(false); setError(null); }}>
              Cancel delete
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
