"use client";

// Intent sidebar: status toggle, label editor, title/description editing.
// Talks to PATCH /api/:org/:repo/issues/:number.

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";

export function IntentSidebar({ org, repo, number, status, statusVersion, labels, title, description, assignees }: {
  org: string; repo: string; number: number;
  status: string; statusVersion: string; labels: string[]; title: string; description: string;
  assignees: string[];
}) {
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [authExpired, setAuthExpired] = useState(false);
  const [optimisticStatus, setOptimisticStatus] = useState<{ number: number; status: string; baseVersion: string } | null>(null);
  const [optimisticLabels, setOptimisticLabels] = useState<{ number: number; labels: string[]; baseVersion: string } | null>(null);
  const currentStatus = optimisticStatus?.number === number && optimisticStatus.baseVersion === statusVersion
    ? optimisticStatus.status
    : status;
  const currentLabels = optimisticLabels?.number === number && optimisticLabels.baseVersion === statusVersion
    ? optimisticLabels.labels
    : labels;
  const mutationDisabled = busy !== null || authExpired;
  const [labelDraft, setLabelDraft] = useState("");
  const [assigneeDraft, setAssigneeDraft] = useState("");
  const [editing, setEditing] = useState(false);
  const [titleDraft, setTitleDraft] = useState(title);
  const [descDraft, setDescDraft] = useState(description);

  useEffect(() => {
    if (optimisticStatus && (optimisticStatus.number !== number || optimisticStatus.baseVersion !== statusVersion)) {
      setOptimisticStatus(null);
    }
  }, [number, optimisticStatus, statusVersion]);

  useEffect(() => {
    if (optimisticLabels && (optimisticLabels.number !== number || optimisticLabels.baseVersion !== statusVersion)) {
      setOptimisticLabels(null);
    }
  }, [number, optimisticLabels, statusVersion]);

  useEffect(() => {
    const onStatusChanged = (event: Event) => {
      const detail = (event as CustomEvent<{ org?: string; repo?: string; number?: number; status?: string }>).detail;
      if (detail?.org !== org || detail.repo !== repo || detail.number !== number || !detail.status) return;
      setOptimisticStatus({ number, status: detail.status, baseVersion: statusVersion });
    };
    window.addEventListener("forge:repo-issue-status-changed", onStatusChanged);
    return () => window.removeEventListener("forge:repo-issue-status-changed", onStatusChanged);
  }, [org, repo, number, statusVersion]);

  async function patch(body: Record<string, unknown>, tag: string): Promise<boolean> {
    if (authExpired) return false;
    setBusy(tag);
    setError(null);
    try {
      const res = await fetch(`/api/${org}/${repo}/issues/${number}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (res.status === 401) {
        setAuthExpired(true);
        setOptimisticStatus(null);
        setOptimisticLabels(null);
        return false;
      }
      if (!res.ok) throw new Error(data.error ?? `failed (${res.status})`);
      const nextStatus = body.status === "open" || body.status === "closed" ? body.status : null;
      if (Array.isArray(body.labels)) {
        const nextLabels = [...new Set(body.labels.map((label) => String(label).trim()).filter(Boolean))];
        setOptimisticLabels({ number, labels: nextLabels, baseVersion: statusVersion });
      }
      if (tag === "edit" && typeof body.title === "string" && typeof body.description === "string") {
        window.dispatchEvent(new CustomEvent("forge:repo-issue-details-changed", {
          detail: { org, repo, number, title: body.title.trim(), description: body.description.trim() },
        }));
      }
      if (tag === "status" && nextStatus) {
        setOptimisticStatus((current) => ({
          number,
          status: nextStatus,
          baseVersion: current?.number === number ? current.baseVersion : statusVersion,
        }));
        window.dispatchEvent(new CustomEvent("forge:repo-issue-status-changed", {
          detail: { org, repo, number, status: nextStatus },
        }));
        window.dispatchEvent(new CustomEvent("forge:repo-issue-count-changed", {
          detail: { org, repo, delta: nextStatus === "closed" ? -1 : 1 },
        }));
      }
      router.refresh();
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return false;
    } finally {
      setBusy(null);
    }
  }

  function addLabel() {
    const draft = labelDraft.trim();
    if (!draft || mutationDisabled) return;
    void patch({ labels: [...currentLabels, draft] }, "label-add").then((saved) => {
      if (saved) setLabelDraft((current) => current === labelDraft ? "" : current);
    });
  }

  const closable = currentStatus === "open" || currentStatus === "in_progress" || currentStatus === "in_review";

  return (
    <div className="space-y-4">
      {authExpired ? (
        <div className="text-[13px] text-[var(--red)]" role="alert">
          <p>Your session ended. This change was not saved.</p>
          <Link className="underline" href={`/login?next=${encodeURIComponent(`/${org}/${repo}/issues/${number}`)}`}>Sign in to continue</Link>
        </div>
      ) : error && <div className="text-[13px] text-[var(--red)]" role="alert">{error}</div>}

      <div className="card p-4 space-y-3">
        <div className="text-xs uppercase tracking-wide text-[var(--text-faint)]">Status</div>
        <div className="text-[13px]">{currentStatus.replace("_", " ")}</div>
        <div className="flex gap-2">
          {currentStatus === "closed" ? (
            <button className="btn text-xs" disabled={mutationDisabled} onClick={() => void patch({ status: "open" }, "status")}>
              Reopen
            </button>
          ) : (
            <button className="btn text-xs" disabled={mutationDisabled || !closable}
              onClick={() => void patch({ status: "closed" }, "status")}>
              Close
            </button>
          )}
        </div>
      </div>

      <div className="card p-4 space-y-3">
        <div className="text-xs uppercase tracking-wide text-[var(--text-faint)]">Labels</div>
        <div className="flex flex-wrap gap-1.5">
          {currentLabels.length === 0 && <span className="text-[12px] text-[var(--text-faint)]">none</span>}
          {currentLabels.map((l) => (
            <button key={l} title="Remove label"
              className="text-[10px] border border-[var(--border-strong)] rounded-full px-2 py-px text-[var(--text-dim)] hover:border-[var(--red)] hover:text-[var(--red)]"
              disabled={mutationDisabled}
              onClick={() => void patch({ labels: currentLabels.filter((x) => x !== l) }, `label-${l}`)}>
              {l} ×
            </button>
          ))}
        </div>
        <div className="flex gap-2">
          <input
            className="input text-[12px]"
            placeholder="add label…"
            value={labelDraft}
            onChange={(e) => setLabelDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && labelDraft.trim()) addLabel();
            }}
          />
          <button
            className="btn text-xs"
            disabled={mutationDisabled || !labelDraft.trim()}
            onClick={addLabel}
          >Add</button>
        </div>
      </div>

      <div className="card p-4 space-y-3">
        <div className="text-xs uppercase tracking-wide text-[var(--text-faint)]">Assignees</div>
        <div className="flex flex-wrap gap-1.5">
          {assignees.length === 0 && <span className="text-[12px] text-[var(--text-faint)]">nobody</span>}
          {assignees.map((a) => (
            <button key={a} title="Remove assignee"
              className="text-[10px] border border-[var(--border-strong)] rounded-full px-2 py-px text-[var(--text-dim)] hover:border-[var(--red)] hover:text-[var(--red)]"
              disabled={mutationDisabled}
              onClick={() => void patch({ assignees: assignees.filter((x) => x !== a) }, `assignee-${a}`)}>
              {a} ×
            </button>
          ))}
        </div>
        <div className="flex gap-2">
          <input
            className="input text-[12px]"
            placeholder="handle…"
            value={assigneeDraft}
            onChange={(e) => setAssigneeDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && assigneeDraft.trim() && !mutationDisabled) {
                void patch({ assignees: [...assignees, assigneeDraft.trim().toLowerCase()] }, "assignee-add");
                setAssigneeDraft("");
              }
            }}
          />
          <button
            className="btn text-xs"
            disabled={mutationDisabled || !assigneeDraft.trim()}
            onClick={() => {
              void patch({ assignees: [...assignees, assigneeDraft.trim().toLowerCase()] }, "assignee-add");
              setAssigneeDraft("");
            }}
          >Assign</button>
        </div>
      </div>

      <div className="card p-4 space-y-3">
        <div className="flex items-center justify-between">
          <div className="text-xs uppercase tracking-wide text-[var(--text-faint)]">Details</div>
          <button className="btn px-2 py-0.5 text-xs" onClick={() => setEditing((v) => !v)}>
            {editing ? "Cancel" : "Edit"}
          </button>
        </div>
        {editing ? (
          <div className="space-y-2">
            <input className="input text-[13px]" value={titleDraft} onChange={(e) => setTitleDraft(e.target.value)} />
            <textarea className="input text-[12.5px]" rows={5} value={descDraft} onChange={(e) => setDescDraft(e.target.value)} />
            <button className="btn btn-primary text-xs" disabled={mutationDisabled || !titleDraft.trim()}
              onClick={() => {
                void patch({ title: titleDraft, description: descDraft }, "edit").then((saved) => {
                  if (saved) setEditing(false);
                });
              }}
            >Save</button>
          </div>
        ) : (
          <div className="text-[12px] text-[var(--text-faint)]">title &amp; description editable</div>
        )}
      </div>
    </div>
  );
}
