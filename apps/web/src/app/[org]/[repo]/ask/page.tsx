"use client";

import { useCallback, useEffect, useState } from "react";
import { useParams } from "next/navigation";
import { Markdown } from "@/components/Markdown";
import type { QaAnswer } from "@forge/shared";

type IndexState = {
  branch: string;
  status: "missing" | "queued" | "indexing" | "ready" | "failed" | "stale";
  currentCommitSha: string | null;
  indexedCommitSha: string | null;
  providerMatches?: boolean;
  failureReason?: string | null;
  needsReindex: boolean;
  canRebuild: boolean;
};

export default function AskPage() {
  const { org, repo } = useParams<{ org: string; repo: string }>();
  const [question, setQuestion] = useState("");
  const [answer, setAnswer] = useState<QaAnswer | null>(null);
  const [busy, setBusy] = useState(false);
  const [index, setIndex] = useState<IndexState | null>(null);
  const [indexError, setIndexError] = useState<string | null>(null);
  const [rebuilding, setRebuilding] = useState(false);
  const shouldPollIndex = index === null || index.status === "queued" || index.status === "indexing";

  const refreshIndexStatus = useCallback(async () => {
    const res = await fetch(`/api/${org}/${repo}/index`);
    const data = (await res.json().catch(() => ({}))) as IndexState & { error?: string };
    if (!res.ok) throw new Error(data.error ?? `could not load index status (${res.status})`);
    setIndex(data);
    setIndexError(null);
    return data;
  }, [org, repo]);

  useEffect(() => {
    let active = true;
    const poll = async () => {
      try {
        const res = await fetch(`/api/${org}/${repo}/index`);
        const data = (await res.json().catch(() => ({}))) as IndexState & { error?: string };
        if (!res.ok) throw new Error(data.error ?? `could not load index status (${res.status})`);
        if (active) {
          setIndex(data);
          setIndexError(null);
        }
      } catch (error) {
        if (active) setIndexError(error instanceof Error ? error.message : String(error));
      }
    };
    void poll();
    const timer = window.setInterval(() => {
      if (shouldPollIndex) void poll();
    }, 2000);
    return () => { active = false; window.clearInterval(timer); };
  }, [org, repo, shouldPollIndex]);

  async function rebuildIndex() {
    setRebuilding(true);
    setIndexError(null);
    try {
      const res = await fetch(`/api/${org}/${repo}/index`, { method: "POST" });
      const data = (await res.json().catch(() => ({}))) as { status?: IndexState["status"]; error?: string };
      if (!res.ok) throw new Error(data.error ?? `could not rebuild index (${res.status})`);
      await refreshIndexStatus();
    } catch (error) {
      setIndexError(error instanceof Error ? error.message : String(error));
    } finally {
      setRebuilding(false);
    }
  }

  async function ask() {
    if (!question.trim() || index?.status !== "ready") return;
    setBusy(true);
    setAnswer(null);
    try {
      const res = await fetch(`/api/${org}/${repo}/ask`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ question }),
      });
      const data = (await res.json()) as QaAnswer & { error?: string; needsReindex?: boolean; status?: IndexState["status"] };
      if (data.error) {
        if (data.needsReindex) {
          setIndex((previous) => previous ? { ...previous, status: data.status ?? "stale", needsReindex: true } : previous);
        }
        setAnswer({ question, answer: `Error: ${data.error}`, citations: [], confidence: 0, mode: "heuristic" });
      }
      else setAnswer(data);
    } catch (err) {
      setAnswer({ question, answer: `Request failed: ${err instanceof Error ? err.message : err}`, citations: [], confidence: 0, mode: "heuristic" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="max-w-3xl">
      <h1 className="text-lg font-semibold mb-1">Ask the codebase</h1>
      <p className="text-[13px] text-[var(--text-dim)] mb-4">
        Semantic search over the indexed branch. Try: “Where is auth handled and how does it fail?”
      </p>

      <div className="card px-4 py-3 mb-4 flex items-center gap-3 flex-wrap" aria-live="polite">
        <div className="flex-1 min-w-[220px]">
          <div className="text-[12px] font-medium">
            {index?.status === "ready" ? "Index is up to date" :
              index?.status === "queued" || index?.status === "indexing" ? "Indexing this branch…" :
              index?.status === "failed" ? "Index rebuild failed" :
              index?.status === "stale" ? "Index needs rebuilding" :
              index?.status === "missing" ? "No current index" : "Checking index status…"}
          </div>
          <div className="text-[11px] text-[var(--text-dim)] mt-0.5">
            {index?.status === "missing" && !index.currentCommitSha
              ? "Push a commit to this branch before building its index."
              : index?.status === "failed"
                ? index.failureReason ?? "The last build failed. Retry the index, and check worker logs and provider settings if it fails again."
                : index?.status === "stale" && index.providerMatches === false
                  ? "The embedding provider changed. Rebuild this branch's index before asking questions."
                  : index?.status === "stale" && index.indexedCommitSha
                    ? `Indexed ${index.indexedCommitSha.slice(0, 7)}; branch head is ${index.currentCommitSha?.slice(0, 7) ?? "unavailable"}. Rebuild to include the latest commit.`
                    : index?.status === "stale"
                      ? "This branch's index is out of date. Rebuild it before asking questions."
                      : index?.status === "queued" || index?.status === "indexing"
                        ? "Indexing can take a few minutes. This page will update automatically."
                : "Questions use only vectors built for the current branch and provider."}
          </div>
        </div>
        {index?.needsReindex && index.currentCommitSha && index.canRebuild && (
          <button className="btn btn-primary text-xs" onClick={rebuildIndex} disabled={rebuilding}>
            {rebuilding ? "Queueing…" : "Rebuild index"}
          </button>
        )}
        {index?.needsReindex && index.currentCommitSha && !index.canRebuild && (
          <span className="text-xs text-[var(--text-dim)]">A repository member can rebuild it.</span>
        )}
      </div>
      {indexError && <div role="alert" className="text-[13px] text-[var(--red)] mb-3">{indexError}</div>}

      <div className="flex gap-2 mb-4">
        <input
          className="input"
          value={question}
          onChange={(e) => setQuestion(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && ask()}
          placeholder="Where is auth handled and how does it fail?"
        />
        <button className="btn btn-primary" onClick={ask} disabled={busy || !question.trim() || index?.status !== "ready"}>
          {busy ? "Thinking…" : "Ask"}
        </button>
      </div>

      {busy && <div className="card p-6 text-center text-[var(--text-dim)] text-[13px]">⟳ Retrieving and ranking chunks…</div>}

      {answer && (
        <div className="card p-5">
          <div className="text-[11px] uppercase tracking-wide text-[var(--text-faint)] mb-2">
            {answer.mode} mode · confidence {(answer.confidence * 100).toFixed(0)}%
          </div>
          <Markdown text={answer.answer} className="text-[13px] leading-relaxed" />
          {answer.citations.length > 0 && (
            <div className="mt-4 pt-4 border-t">
              <div className="text-xs uppercase tracking-wide text-[var(--text-faint)] mb-2">Citations</div>
              {answer.citations.map((c, i) => (
                <div key={i} className="mb-2">
                  <div className="mono text-[12px] text-[var(--accent)]">{c.path}:{c.lineStart}–{c.lineEnd}{c.symbol ? ` (${c.symbol})` : ""}</div>
                  <pre className="text-[11.5px] mono text-[var(--text-dim)] mt-1 overflow-x-auto">{c.snippet}</pre>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
