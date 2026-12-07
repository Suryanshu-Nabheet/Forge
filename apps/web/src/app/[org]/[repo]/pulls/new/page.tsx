"use client";

import { Suspense, useEffect, useState, type FormEvent } from "react";
import { useRouter, useParams, useSearchParams } from "next/navigation";
import { ArrowLeft, ArrowRight, GitBranch, GitPullRequest, Info, RefreshCw } from "lucide-react";

interface BranchInfo {
  branches: string[];
  defaultBranch: string;
}

// useSearchParams() requires a Suspense boundary for prerendering (Next 15).
export default function NewPullPage() {
  return <Suspense fallback={<div className="new-pr-loading" role="status">Loading pull request form…</div>}><NewPullForm /></Suspense>;
}

function NewPullForm() {
  const router = useRouter();
  const { org: orgSlug, repo: repoName } = useParams<{ org: string; repo: string }>();
  const searchParams = useSearchParams();
  const [info, setInfo] = useState<BranchInfo | null>(null);
  const [head, setHead] = useState("");
  const [base, setBase] = useState("");
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [busy, setBusy] = useState(false);
  const [loadingBranches, setLoadingBranches] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);

  const wantedBase = searchParams.get("base") ?? "";
  const wantedHead = searchParams.get("head") ?? "";

  useEffect(() => {
    let cancelled = false;
    setLoadingBranches(true);
    setLoadError(null);
    (async () => {
      try {
        const res = await fetch(`/api/${orgSlug}/${repoName}/pulls/new`, { method: "GET" });
        const data = await res.json().catch(() => ({})) as BranchInfo & { error?: string };
        if (!res.ok) throw new Error(data.error ?? `Could not load branches (${res.status}).`);
        if (cancelled) return;
        const branches = Array.isArray(data.branches) ? data.branches : [];
        setInfo({ branches, defaultBranch: data.defaultBranch ?? branches[0] ?? "" });
        const selectedBase = branches.includes(wantedBase) ? wantedBase : data.defaultBranch ?? branches[0] ?? "";
        setBase(selectedBase);
        if (wantedHead && branches.includes(wantedHead)) {
          setHead(wantedHead);
        } else {
          setHead(branches.find((branch) => branch !== selectedBase) ?? "");
        }
      } catch (e) {
        if (!cancelled) setLoadError(e instanceof Error ? e.message : "Could not load branches. Try again.");
      } finally {
        if (!cancelled) setLoadingBranches(false);
      }
    })();
    return () => { cancelled = true; };
  }, [orgSlug, repoName, wantedBase, wantedHead, retry]);

  const branches = info?.branches ?? [];
  const sameBranch = Boolean(base && head && base === head);
  const canCompare = Boolean(base && head && !sameBranch);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || loadingBranches || !title.trim() || !canCompare) return;
    setBusy(true);
    setError(null);
    let navigating = false;
    try {
      const res = await fetch(`/api/${orgSlug}/${repoName}/pulls/new`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: title.trim(), head, base, description: description.trim() }),
      });
      const data = await res.json().catch(() => ({})) as { number?: number; error?: string };
      if (!res.ok) throw new Error(data.error ?? `Could not create pull request (${res.status}).`);
      if (!Number.isInteger(data.number)) throw new Error("Forge created the pull request but did not return its number. Reload the pull request list to find it.");
      navigating = true;
      const destination = `/${orgSlug}/${repoName}/pulls/${data.number}`;
      const currentCount = Number(document.querySelector<HTMLElement>(".repo-tabs")?.dataset.pullRequestCount ?? "0");
      try {
        sessionStorage.setItem(`forge:pending-pull-request-count:${destination}`, String((Number.isInteger(currentCount) ? currentCount : 0) + 1));
      } catch {
        // Navigation still succeeds when browser storage is unavailable.
      }
      router.push(destination);
      window.dispatchEvent(new CustomEvent("forge:repo-navigation-started", {
        detail: { org: orgSlug, repo: repoName, href: destination },
      }));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not create pull request. Check your connection and try again.");
    } finally {
      if (!navigating) setBusy(false);
    }
  }

  const compareHref = canCompare
    ? `/${orgSlug}/${repoName}/compare?base=${encodeURIComponent(base)}&head=${encodeURIComponent(head)}`
    : null;

  return (
    <div className="new-pr-page">
      <a className="new-pr-back" href={`/${orgSlug}/${repoName}/pulls`}><ArrowLeft size={13} aria-hidden="true" />Pull requests</a>
      <header className="new-pr-heading">
        <div>
          <p className="new-pr-eyebrow">{orgSlug}/{repoName}</p>
          <h1>Open a pull request</h1>
          <p>Propose changes from a branch and give reviewers the context they need.</p>
        </div>
      </header>

      <div className="new-pr-layout">
        <form className="card new-pr-form" onSubmit={(event) => void submit(event)}>
          {loadError && (
            <div className="new-pr-error" role="alert"><span>{loadError}</span><button type="button" className="btn" onClick={() => setRetry((value) => value + 1)}><RefreshCw size={12} aria-hidden="true" />Try again</button></div>
          )}

          {loadingBranches ? (
            <div className="new-pr-branch-loading" role="status"><span className="skeleton h-3 w-36" /><span className="skeleton h-9 w-full" /></div>
          ) : branches.length < 2 ? (
            <div className="new-pr-branch-empty">
              <GitBranch size={17} aria-hidden="true" />
              <div><strong>Push another branch first</strong><p>A pull request compares two different branches. This repository needs at least two branches.</p><a href={`/${orgSlug}/${repoName}`}>View repository code <ArrowRight size={12} aria-hidden="true" /></a></div>
            </div>
          ) : (
            <section className="new-pr-branches" aria-labelledby="new-pr-branches-heading">
              <div className="new-pr-section-heading"><div><h2 id="new-pr-branches-heading">Choose branches</h2><p>Changes from the head branch will be proposed for the base branch.</p></div>{info?.defaultBranch && <span className="new-pr-default-badge">Default: {info.defaultBranch}</span>}</div>
              <div className="new-pr-selectors">
                <label htmlFor="new-pr-base"><span>Base <small>where changes go</small></span>
                  <select id="new-pr-base" className="input mono" value={base} onChange={(event) => { setBase(event.target.value); setError(null); }}>
                    {branches.map((branch) => <option key={branch} value={branch}>{branch}</option>)}
                  </select>
                </label>
                <ArrowLeft className="new-pr-branch-arrow" size={17} aria-label="Head merges into base" />
                <label htmlFor="new-pr-head"><span>Head <small>the branch to merge</small></span>
                  <select id="new-pr-head" className="input mono" value={head} onChange={(event) => { setHead(event.target.value); setError(null); }}>
                    {branches.map((branch) => <option key={branch} value={branch}>{branch}</option>)}
                  </select>
                </label>
              </div>
              {sameBranch && <p className="new-pr-branch-warning" role="status">Choose two different branches to open a pull request.</p>}
              {compareHref && <a className="new-pr-compare-link" href={compareHref}><GitBranch size={12} aria-hidden="true" />Review branch comparison <ArrowRight size={12} aria-hidden="true" /></a>}
            </section>
          )}

          <div className="new-pr-field">
            <div className="new-pr-label-row"><label htmlFor="new-pr-title">Title <span>Required</span></label><span>{title.length}/256</span></div>
            <input id="new-pr-title" className="input" placeholder="Merge feature X into main" value={title} onChange={(event) => { setTitle(event.target.value); setError(null); }} maxLength={256} required />
            <p>Summarize the change so reviewers can understand it at a glance.</p>
          </div>

          <div className="new-pr-field">
            <div className="new-pr-label-row"><label htmlFor="new-pr-description">Description</label><span>Optional</span></div>
            <textarea id="new-pr-description" className="input" rows={6} value={description} onChange={(event) => { setDescription(event.target.value); setError(null); }} placeholder="What changed and why? Include test steps or anything reviewers should know." />
            <p>Markdown is supported. You can link this pull request to an issue after it is created.</p>
          </div>

          {error && <div className="new-pr-error" role="alert">{error}</div>}
          <div className="new-pr-submit-row">
            <span><Info size={13} aria-hidden="true" /> You can add reviewers and link an issue next.</span>
            <button className="btn btn-primary" type="submit" disabled={busy || loadingBranches || branches.length < 2 || !title.trim() || !canCompare}>
              {busy ? "Creating…" : "Create pull request"}
            </button>
          </div>
        </form>

        <aside className="new-pr-tips">
          <div className="card new-pr-tip-card">
            <div className="new-pr-tip-icon"><GitPullRequest size={16} aria-hidden="true" /></div>
            <h2>Before you open it</h2>
            <ul>
              <li><strong>Check the direction</strong><span>Head is the branch with your changes. Base is where they will be merged.</span></li>
              <li><strong>Review the diff</strong><span>Use the branch comparison to check commits and file changes.</span></li>
              <li><strong>Give reviewers context</strong><span>Explain the reason for the change and how you tested it.</span></li>
            </ul>
          </div>
        </aside>
      </div>
    </div>
  );
}
