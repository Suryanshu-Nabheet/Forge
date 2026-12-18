"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { Markdown } from "@/components/Markdown";

interface ReleaseActionsProps {
  org: string;
  repo: string;
  tagName: string;
  name: string;
  notes: string | null;
  prerelease: boolean;
  targetSha: string;
  createdAt: string;
  canManage: boolean;
}

export function ReleaseActions({ org, repo, tagName, name: initialName, notes: initialNotes, prerelease: initialPrerelease, targetSha, createdAt, canManage }: ReleaseActionsProps) {
  const router = useRouter();
  const [editing, setEditing] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState(initialName);
  const [notes, setNotes] = useState(initialNotes ?? "");
  const [prerelease, setPrerelease] = useState(initialPrerelease);
  const [displayName, setDisplayName] = useState(initialName);
  const [displayNotes, setDisplayNotes] = useState(initialNotes);
  const [displayPrerelease, setDisplayPrerelease] = useState(initialPrerelease);
  const [deleted, setDeleted] = useState(false);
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
      setDisplayName(name.trim());
      setDisplayNotes(notes.trim() || null);
      setDisplayPrerelease(prerelease);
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
      setDeleted(true);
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

  if (deleted) return null;

  return (
    <article className="card p-4" data-release-tag={tagName}>
      <div className="flex items-baseline gap-3 flex-wrap">
        <span className="font-semibold">{displayName}</span>
        <span className="mono text-xs text-[var(--accent)]">{tagName}</span>
        {displayPrerelease && <span className="text-[10px] uppercase border border-[var(--yellow)] text-[var(--yellow)] rounded-full px-1.5 py-px">pre-release</span>}
        <span className="flex-1" />
        <Link href={`/${org}/${repo}/commits/${targetSha}`}
          className="mono text-xs text-[var(--text-faint)] hover:text-[var(--accent)]">
          {targetSha.slice(0, 7)}
        </Link>
        <span className="text-xs text-[var(--text-faint)]">{new Date(createdAt).toLocaleDateString()}</span>
      </div>
      {displayNotes && <div className="mt-3 text-[13px] leading-relaxed"><Markdown text={displayNotes} /></div>}
      {canManage && <div className="release-actions mt-3 border-t border-[var(--border)] pt-3">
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
      </div>}
    </article>
  );
}
