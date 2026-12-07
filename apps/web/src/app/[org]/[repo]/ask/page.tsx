"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useParams, useRouter } from "next/navigation";
import { Markdown } from "@/components/Markdown";
import type { QaAnswer } from "@forge/shared";

type IndexState = {
  branch: string;
  status: "missing" | "queued" | "indexing" | "ready" | "failed" | "stale";
  currentCommitSha: string | null;
  indexedCommitSha: string | null;
  providerMatches?: boolean;
  provider: string | null;
  model: string | null;
  dimension: number | null;
  failureReason?: string | null;
  needsReindex: boolean;
  canRebuild: boolean;
};

export default function AskPage() {
  const { org, repo } = useParams<{ org: string; repo: string }>();
  const router = useRouter();
  const [branchOptions, setBranchOptions] = useState<string[]>([]);
  const [defaultBranch, setDefaultBranch] = useState("");
  const [branch, setBranch] = useState("");
  const selectedBranch = useRef("");
  const [branchesLoaded, setBranchesLoaded] = useState(false);
  const [branchesLoading, setBranchesLoading] = useState(true);
  const [branchesError, setBranchesError] = useState<string | null>(null);
  const [branchNotice, setBranchNotice] = useState<string | null>(null);
  const branchLoadRequest = useRef(0);
  const missingBranchRefresh = useRef<string | null>(null);
  const [question, setQuestion] = useState("");
  const [answer, setAnswer] = useState<QaAnswer | null>(null);
  const [busy, setBusy] = useState(false);
  const [index, setIndex] = useState<IndexState | null>(null);
  const [indexError, setIndexError] = useState<string | null>(null);
  const [rebuilding, setRebuilding] = useState(false);
  const shouldPollIndex = !branchesLoaded || branchesLoading || index === null || index.status === "queued" || index.status === "indexing";

  const loadBranches = useCallback(async (preferredBranch?: string, fromMissingBranch = false) => {
    const requestId = ++branchLoadRequest.current;
    if (!fromMissingBranch) missingBranchRefresh.current = null;
    setBranchesLoading(true);
    setBranchesError(null);
    setBranchNotice(null);
    try {
      const res = await fetch(`/api/${org}/${repo}/branches`, { cache: "no-store" });
      const data = (await res.json().catch(() => ({}))) as { branches?: unknown; defaultBranch?: string; error?: string };
      if (!res.ok || !Array.isArray(data.branches)) throw new Error(data.error ?? `could not load repository branches (${res.status})`);
      const names = data.branches.filter((name): name is string => typeof name === "string");
      const requestedDefault = typeof data.defaultBranch === "string" ? data.defaultBranch : "";
      const fallback = names.includes(requestedDefault) ? requestedDefault : names[0] ?? "";
      const requested = preferredBranch ?? new URLSearchParams(window.location.search).get("branch");
      const selected = requested && names.includes(requested) ? requested : fallback;
      if (requestId !== branchLoadRequest.current) return;

      const previousBranch = selectedBranch.current;
      setBranchOptions(names);
      setDefaultBranch(fallback);
      selectedBranch.current = selected;
      setBranch(selected);
      setBranchesLoaded(true);
      setIndexError(null);
      if (previousBranch !== selected) {
        setIndex(null);
        setAnswer(null);
      }
      if (selected !== requested) missingBranchRefresh.current = null;
      if (requested && requested !== selected) {
        const query = selected && selected !== fallback ? `?branch=${encodeURIComponent(selected)}` : "";
        const notice = selected
          ? `Branch “${requested}” is no longer available. Switched to “${selected}”.`
          : `Branch “${requested}” is no longer available. This repository has no branches.`;
        setBranchNotice(notice);
        router.replace(`/${org}/${repo}/ask${query}`, { scroll: false });
      }
    } catch (error) {
      if (requestId === branchLoadRequest.current) {
        setBranchesError(error instanceof Error ? error.message : String(error));
        setBranchesLoaded(true);
      }
    } finally {
      if (requestId === branchLoadRequest.current) setBranchesLoading(false);
    }
  }, [org, repo, router]);

  useEffect(() => {
    void loadBranches();
    return () => { branchLoadRequest.current += 1; };
  }, [loadBranches]);

  const refreshIndexStatus = useCallback(async () => {
    if (!branch) throw new Error("Select a repository branch before checking its index.");
    const res = await fetch(`/api/${org}/${repo}/index?branch=${encodeURIComponent(branch)}`);
    const data = (await res.json().catch(() => ({}))) as IndexState & { error?: string };
    if (!res.ok) throw new Error(data.error ?? `could not load index status (${res.status})`);
    if (selectedBranch.current === branch) {
      setIndex(data);
      setIndexError(null);
    }
    return data;
  }, [org, repo, branch]);

  useEffect(() => {
    if (!branchesLoaded || branchesLoading || !branch) return;
    let active = true;
    const poll = async () => {
      try {
        const res = await fetch(`/api/${org}/${repo}/index?branch=${encodeURIComponent(branch)}`);
        const data = (await res.json().catch(() => ({}))) as IndexState & { error?: string };
        if (!res.ok) throw new Error(data.error ?? `could not load index status (${res.status})`);
        if (active && selectedBranch.current === branch) {
          setIndex(data);
          setIndexError(null);
          if (data.status === "missing" && !data.currentCommitSha && missingBranchRefresh.current !== branch) {
            missingBranchRefresh.current = branch;
            void loadBranches(branch, true);
          }
        }
      } catch (error) {
        if (active && selectedBranch.current === branch) setIndexError(error instanceof Error ? error.message : String(error));
      }
    };
    void poll();
    const timer = window.setInterval(() => {
      if (shouldPollIndex) void poll();
    }, 2000);
    return () => { active = false; window.clearInterval(timer); };
  }, [org, repo, branch, branchesLoaded, branchesLoading, shouldPollIndex, loadBranches]);

  function selectBranch(nextBranch: string) {
    if (!nextBranch || nextBranch === branch) return;
    selectedBranch.current = nextBranch;
    missingBranchRefresh.current = null;
    setBranch(nextBranch);
    setIndex(null);
    setIndexError(null);
    setAnswer(null);
    const query = nextBranch === defaultBranch ? "" : `?branch=${encodeURIComponent(nextBranch)}`;
    router.replace(`/${org}/${repo}/ask${query}`, { scroll: false });
  }

  async function rebuildIndex() {
    const rebuildingBranch = branch;
    setRebuilding(true);
    setIndexError(null);
    try {
      const res = await fetch(`/api/${org}/${repo}/index`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ branch }),
      });
      const data = (await res.json().catch(() => ({}))) as { status?: IndexState["status"]; error?: string };
      if (!res.ok) throw new Error(data.error ?? `could not rebuild index (${res.status})`);
      await refreshIndexStatus();
    } catch (error) {
      if (selectedBranch.current === rebuildingBranch) {
        setIndexError(error instanceof Error ? error.message : String(error));
      }
    } finally {
      setRebuilding(false);
    }
  }

  async function ask() {
    if (busy || !question.trim() || index?.status !== "ready") return;
    const askedBranch = branch;
    setBusy(true);
    setAnswer(null);
    try {
      const res = await fetch(`/api/${org}/${repo}/ask`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ question, branch }),
      });
      const data = (await res.json()) as QaAnswer & { error?: string; needsReindex?: boolean; status?: IndexState["status"] };
      if (selectedBranch.current !== askedBranch) return;
      if (data.error) {
        if (data.needsReindex) {
          setIndex((previous) => previous ? { ...previous, status: data.status ?? "stale", needsReindex: true } : previous);
        }
        setAnswer({ question, answer: `Error: ${data.error}`, citations: [], confidence: 0, mode: "heuristic" });
      }
      else setAnswer(data);
    } catch (err) {
      if (selectedBranch.current === askedBranch) {
        setAnswer({ question, answer: `Request failed: ${err instanceof Error ? err.message : err}`, citations: [], confidence: 0, mode: "heuristic" });
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="max-w-3xl">
      <h1 className="text-lg font-semibold mb-1">Ask the codebase</h1>
      <p className="text-[13px] text-[var(--text-dim)] mb-4">
        Semantic search over the selected branch. Try: “Where is auth handled and how does it fail?”
      </p>

      <div className="card px-4 py-3 mb-4 flex items-center gap-3 flex-wrap" aria-live="polite">
        {branchOptions.length > 1 && (
          <label className="flex items-center gap-2 text-[11px] text-[var(--text-dim)]">
            <span>Branch</span>
            <select className="input text-xs" style={{ width: "auto", minWidth: "170px" }} value={branch} disabled={branchesLoading || Boolean(branchesError)} onChange={(event) => selectBranch(event.target.value)}>
              {branchOptions.map((name) => <option key={name} value={name}>{name}{name === defaultBranch ? " (default)" : ""}</option>)}
            </select>
          </label>
        )}
        <div className="flex-1 min-w-[220px]">
          <div className="text-[12px] font-medium">
            {branchesLoading || !branchesLoaded ? "Loading repository branches…" :
              branchesError ? "Branch list unavailable" :
              !branch && branchOptions.length === 0 ? "No branches yet" :
              !branch ? "Select a branch" :
              index?.status === "ready" ? "Index is up to date" :
              index?.status === "queued" || index?.status === "indexing" ? "Indexing this branch…" :
              index?.status === "failed" ? "Index rebuild failed" :
              index?.status === "stale" ? "Index needs rebuilding" :
              index?.status === "missing" ? "No current index" : "Checking index status…"}
          </div>
          <div className="text-[11px] text-[var(--text-dim)] mt-0.5">
            {branchesError
              ? "Retry loading branches before checking index status or asking questions."
              : branchesLoaded && !branch && branchOptions.length === 0
                ? "Push a commit to create the first branch, then reload the branch list."
                : index?.status === "missing" && !index.currentCommitSha
              ? "Push a commit to this branch before building its index."
              : index?.status === "failed"
                ? `Last build failed. ${index.failureReason ?? "Retry the index, and check worker logs and provider settings if it fails again."}`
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
          {index && (
            <div className="text-[11px] text-[var(--text-dim)] mt-2 flex flex-wrap gap-x-3 gap-y-1">
              <span>Branch: <span className="mono">{index.branch}</span></span>
              {index.indexedCommitSha && (
                <span>Indexed commit: <a className="mono text-[var(--accent)]" href={`/${org}/${repo}/commits/${index.indexedCommitSha}`}>{index.indexedCommitSha.slice(0, 7)}</a></span>
              )}
              {index.provider && <span>Provider: {index.provider}</span>}
              {index.model && <span>Model: {index.model}</span>}
              {index.dimension !== null && <span>{index.dimension}-dimension vectors</span>}
              {index.status !== "missing" && index.providerMatches !== undefined && (
                <span>{index.providerMatches ? "Matches current settings" : "Provider changed"}</span>
              )}
            </div>
          )}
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
      {branchesError && (
        <div role="alert" className="mb-3 flex items-center gap-3 text-[13px] text-[var(--red)]">
          <span>{branchesError}</span>
          <button className="btn text-xs" onClick={() => void loadBranches()} disabled={branchesLoading}>
            {branchesLoading ? "Loading branches…" : "Retry branch list"}
          </button>
        </div>
      )}
      {branchNotice && <div role="status" className="mb-3 text-[13px] text-[var(--text-dim)]">{branchNotice}</div>}
      {branchesLoaded && !branchesLoading && !branchesError && !branch && branchOptions.length === 0 && (
        <div role="status" className="mb-3 flex items-center gap-3 text-[13px] text-[var(--text-dim)]">
          <span>This repository has no branches to index yet.</span>
          <button className="btn text-xs" onClick={() => void loadBranches()} disabled={branchesLoading}>Reload branches</button>
        </div>
      )}
      {indexError && <div role="alert" className="text-[13px] text-[var(--red)] mb-3">{indexError}</div>}

      <div className="flex gap-2 mb-4">
        <input
          className="input"
          value={question}
          disabled={!branch || branchesLoading || Boolean(branchesError)}
          onChange={(e) => setQuestion(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && ask()}
          placeholder="Where is auth handled and how does it fail?"
        />
        <button className="btn btn-primary" onClick={ask} disabled={busy || !branch || branchesLoading || Boolean(branchesError) || !question.trim() || index?.status !== "ready"}>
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
