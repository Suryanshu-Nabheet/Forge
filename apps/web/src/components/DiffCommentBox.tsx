"use client";

// Inline comment composer anchored to a diff line (path/line/side), with
// optional threading (inReplyTo for replies).

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { MessageSquare } from "lucide-react";
import { Markdown } from "./Markdown";

export function ThreadResolveButton({ org, repo, number, rootId, resolved }: {
  org: string; repo: string; number: number; rootId: number; resolved: boolean;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [isResolved, setIsResolved] = useState(resolved);
  const lastResolvedPropRef = useRef(resolved);
  const [error, setError] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState("");

  useEffect(() => {
    if (lastResolvedPropRef.current === resolved) return;
    lastResolvedPropRef.current = resolved;
    setIsResolved(resolved);
  }, [resolved]);

  async function toggle() {
    if (busy) return;
    setBusy(true);
    setError(null);
    setAnnouncement(isResolved ? "Reopening conversation…" : "Resolving conversation…");
    try {
      const res = await fetch(`/api/${org}/${repo}/pulls/${number}/threads`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ rootId, resolved: !isResolved }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) throw new Error(data.error ?? `failed (${res.status})`);
      const nextResolved = !isResolved;
      setIsResolved(nextResolved);
      setAnnouncement(nextResolved ? "Conversation resolved." : "Conversation reopened.");
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setAnnouncement("");
    } finally {
      setBusy(false);
    }
  }

  return (
    <span className="inline-flex items-center gap-1.5">
      <span className="sr-only" role="status" aria-live="polite" aria-atomic="true">{announcement}</span>
      {error && <span className="text-[11px] text-[var(--red)]" role="alert">{error}</span>}
      <button
        className="btn px-2 py-0.5 text-[10px]"
        disabled={busy}
        aria-busy={busy}
        title={isResolved ? "Reopen conversation" : "Resolve conversation"}
        onClick={() => void toggle()}
      >
        {busy ? "…" : isResolved ? "Reopen" : "Resolve"}
      </button>
    </span>
  );
}

export function DiffCommentBox({ org, repo, number, path, line, side, inReplyTo, existingCommentIds = [], onDone }: {
  org: string; repo: string; number: number;
  path?: string; line?: number; side?: "old" | "new";
  inReplyTo?: number;
  existingCommentIds?: number[];
  onDone?: () => void;
}) {
  const router = useRouter();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [sessionExpired, setSessionExpired] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [announcement, setAnnouncement] = useState("");
  const [optimisticComment, setOptimisticComment] = useState<{ id: number; body: string } | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const restoreTriggerFocusRef = useRef(false);

  useEffect(() => {
    if (open || !restoreTriggerFocusRef.current) return;
    restoreTriggerFocusRef.current = false;
    if (document.activeElement === document.body) triggerRef.current?.focus();
  }, [open]);

  function restoreTriggerFocus() {
    restoreTriggerFocusRef.current = true;
  }

  async function submit() {
    if (!text.trim() || busy || sessionExpired) return;
    setBusy(true);
    setError(null);
    setAnnouncement("Posting inline comment…");
    try {
      const res = await fetch(`/${org}/${repo}/pulls/${number}/comments`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          body: text,
          ...(path !== undefined ? { path } : {}),
          ...(line !== undefined ? { line } : {}),
          side: side ?? "new",
          ...(inReplyTo !== undefined ? { inReplyTo } : {}),
        }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string; id?: number };
      if (res.status === 401) {
        setSessionExpired(true);
        setError("Your session ended. This comment was not saved.");
        setAnnouncement("");
        return;
      }
      if (!res.ok) throw new Error(data.error ?? `failed (${res.status})`);
      if (path !== undefined && line !== undefined && Number.isSafeInteger(data.id)) {
        setOptimisticComment({ id: data.id!, body: text.trim() });
      }
      setText("");
      setOpen(false);
      setAnnouncement("Inline comment posted.");
      onDone?.();
      router.refresh();
      restoreTriggerFocus();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setAnnouncement("");
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <span className="sr-only" role="status" aria-live="polite" aria-atomic="true">{announcement}</span>
      {optimisticComment && !existingCommentIds.includes(optimisticComment.id) && path !== undefined && line !== undefined && (
        <div className="my-1.5 p-2.5 rounded text-[12px] mono border border-[var(--border-strong)]" data-optimistic-inline-comment="true">
          <div className="text-[10px] uppercase tracking-wide text-[var(--text-faint)] mb-1">human · you</div>
          <Markdown text={optimisticComment.body} className="text-[13px] leading-relaxed" />
        </div>
      )}
      <button
        ref={triggerRef}
        type="button"
        hidden={open}
        aria-label={inReplyTo !== undefined ? "Reply to inline comment" : line !== undefined ? `Add inline comment to line ${line}` : "Add pull request comment"}
        aria-expanded={open}
        className="ml-2 inline-flex items-center text-[10px] text-[var(--text-faint)] hover:text-[var(--accent)]"
        title={inReplyTo !== undefined ? "Reply to this comment" : "Comment on this line"}
        onClick={() => {
          setError(null);
          setAnnouncement("");
          setOpen(true);
        }}
      >
        <MessageSquare size={13} aria-hidden="true" />
      </button>
      {open && (
        <div className="diff-comment-composer my-1.5 p-2 rounded border border-[var(--border-strong)] bg-[var(--bg)]">
          <textarea
            className="input mono text-[12px]"
            rows={2}
            autoFocus
            aria-label={inReplyTo !== undefined ? "Write an inline reply" : `Comment on ${path ?? "pull request"}${line !== undefined ? `, line ${line}` : ""}`}
            placeholder={inReplyTo ? "Reply…" : "Leave an inline comment…"}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                void submit();
              }
            }}
          />
          {error && <div className="text-[11px] text-[var(--red)] mt-1" role="alert">
            {error}{sessionExpired && <> <a href={`/login?next=${encodeURIComponent(`/${org}/${repo}/pulls/${number}`)}`}>Sign in to continue</a>.</>}
          </div>}
          <div className="flex justify-end gap-2 mt-1.5">
            <button className="btn px-2 py-0.5 text-xs" disabled={busy} onClick={() => {
              setOpen(false);
              setText("");
              setError(null);
              setAnnouncement("");
              restoreTriggerFocus();
            }}>Cancel</button>
            <button className="btn btn-primary px-2 py-0.5 text-xs" disabled={busy || sessionExpired || !text.trim()} onClick={() => void submit()}>
              {busy ? "Posting…" : "Comment"}
            </button>
          </div>
        </div>
      )}
    </>
  );
}
