import { findVisibleRepo } from "@/server/authz";
import { listIntents } from "@/server/api";
import { ArrowRight, CheckCircle2, CircleDot, Clock3, GitBranch, Plus, Search, Sparkles, Tag } from "lucide-react";

export const dynamic = "force-dynamic";

const PAGE_SIZE = 30;

export default async function IssuesPage({ params, searchParams }: {
  params: Promise<{ org: string; repo: string }>;
  searchParams: Promise<{ before?: string; state?: string; q?: string }>;
}) {
  const { org, repo } = await params;
  const { before, state, q } = await searchParams;
  const beforeNum = before && /^\d+$/.test(before) ? Number(before) : undefined;
  const stateFilter = state === "open" || state === "closed" ? state : "all";
  const query = (q ?? "").trim().slice(0, 100);
  const info = await findVisibleRepo(org, repo);
  if (!info) return <div className="text-[var(--text-dim)]">not found</div>;
  const pageIntents = await listIntents(info.repoId, beforeNum, PAGE_SIZE);
  const newest = pageIntents[0]?.number;
  const oldest = pageIntents[pageIntents.length - 1]?.number;
  const isClosed = (status: string) => status === "done" || status === "closed";
  const activeCount = pageIntents.filter((intent) => !isClosed(intent.status)).length;
  const closedCount = pageIntents.length - activeCount;
  const plannedCount = pageIntents.filter((intent) => intent.hasPlan).length;
  const searchText = query.toLocaleLowerCase();
  const intents = pageIntents.filter((intent) => {
    if (stateFilter === "open" && isClosed(intent.status)) return false;
    if (stateFilter === "closed" && !isClosed(intent.status)) return false;
    if (!searchText) return true;
    return [intent.title, intent.authorHandle, intent.branchName ?? "", intent.kind, String(intent.number), ...intent.labels]
      .join(" ").toLocaleLowerCase().includes(searchText);
  });

  return (
    <div className="intent-page">
      <header className="page-heading intent-heading">
        <div>
          <h1>Intents &amp; issues</h1>
          <p>Turn a task into a plan, connect it to a branch, and follow it through review.</p>
        </div>
        <a href={`/${org}/${repo}/issues/new`} className="btn btn-primary"><Plus size={15} aria-hidden="true" />New intent</a>
      </header>

      <div className="repo-list-toolbar">
        <nav className="repo-list-filters" aria-label="Issue filters">
          {[
            { value: "all", label: "All", count: pageIntents.length },
            { value: "open", label: "Open", count: activeCount },
            { value: "closed", label: "Closed", count: closedCount },
          ].map((filter) => (
            <a
              key={filter.value}
              href={issueListHref(org, repo, filter.value, query, beforeNum)}
              aria-current={stateFilter === filter.value ? "page" : undefined}
              className={`repo-list-filter${stateFilter === filter.value ? " is-active" : ""}`}
            >
              <span>{filter.label}</span><span className="repo-list-filter-count">{filter.count}</span>
            </a>
          ))}
        </nav>
        <form action={`/${org}/${repo}/issues`} method="get" role="search" className="repo-list-search">
          <Search size={15} aria-hidden="true" />
          <input type="search" name="q" defaultValue={query} maxLength={100} aria-label="Search issues on this page" placeholder="Search this page" />
          {stateFilter !== "all" && <input type="hidden" name="state" value={stateFilter} />}
          {beforeNum !== undefined && <input type="hidden" name="before" value={beforeNum} />}
          <button type="submit" className="btn">Search</button>
        </form>
      </div>

      {pageIntents.length > 0 && (
        <div className="intent-summary" aria-label="Intent counts on this page">
          <span><Sparkles size={14} aria-hidden="true" /><strong>{plannedCount}</strong> with a plan</span>
          {(beforeNum !== undefined || pageIntents.length === PAGE_SIZE) && <span className="intent-summary-note">Counts for this page</span>}
        </div>
      )}

      {intents.length === 0 ? (
        <div className="intent-empty card">
          <span className="intent-empty-icon"><CircleDot size={22} aria-hidden="true" /></span>
          <h2>{pageIntents.length > 0 ? "No issues match these filters" : beforeNum ? "No older intents on this page" : "No intents yet"}</h2>
          <p>{pageIntents.length > 0
            ? "Try another search or status, or clear the current filters."
            : beforeNum ? "You’ve reached the end of the intent history." : "Create a work item to describe the change, draft a plan, and connect the implementation to a branch."}</p>
          {pageIntents.length > 0 && <a href={issueListHref(org, repo, "all", "", beforeNum)} className="intent-text-link">Clear issue filters<ArrowRight size={14} aria-hidden="true" /></a>}
          {pageIntents.length === 0 && !beforeNum && <a href={`/${org}/${repo}/issues/new`} className="btn btn-primary"><Plus size={15} aria-hidden="true" />Create an intent</a>}
          {pageIntents.length === 0 && beforeNum && <a href={`/${org}/${repo}/issues`} className="intent-text-link">Return to the latest intents<ArrowRight size={14} aria-hidden="true" /></a>}
        </div>
      ) : (
        <section className="intent-list card" aria-label="Repository intents">
          {intents.map((intent) => {
            const completed = intent.status === "done" || intent.status === "closed";
            return (
              <a key={intent.id} href={`/${org}/${repo}/issues/${intent.number}`} className="intent-list-row">
                <span className={`intent-status-icon ${completed ? "is-complete" : "is-active"}`}>
                  {completed ? <CheckCircle2 size={17} aria-hidden="true" /> : <CircleDot size={17} aria-hidden="true" />}
                </span>
                <span className="intent-list-main">
                  <span className="intent-list-title"><strong>{intent.title}</strong><span className="intent-list-number">#{intent.number}</span></span>
                  <span className="intent-list-meta">
                    <span>by {intent.authorHandle}</span><span aria-hidden="true">·</span><span>{intent.kind}</span>
                    {intent.hasPlan && <span className="intent-plan-badge"><Sparkles size={11} aria-hidden="true" />Plan ready</span>}
                    {intent.branchName && <span className="intent-branch-badge"><GitBranch size={11} aria-hidden="true" />{intent.branchName}</span>}
                  </span>
                  {intent.labels.length > 0 && <span className="intent-label-list">{intent.labels.map((label) => <span key={label}><Tag size={10} aria-hidden="true" />{label}</span>)}</span>}
                </span>
                <span className="intent-list-details">
                  <span className={`intent-status-pill status-${intent.status}`}>{statusLabel(intent.status)}</span>
                  <span className="intent-created"><Clock3 size={12} aria-hidden="true" /><time dateTime={intent.createdAt}>{timeAgo(intent.createdAt)}</time></span>
                </span>
                <ArrowRight className="intent-list-arrow" size={15} aria-hidden="true" />
              </a>
            );
          })}
        </section>
      )}

      {pageIntents.length === PAGE_SIZE && oldest !== undefined && (
        <nav aria-label="Intent pages" className="intent-pagination">
          {beforeNum && newest !== undefined ? <a href={issueListHref(org, repo, stateFilter, query, newest)}>← Newer intents</a> : <span />}
          <a href={issueListHref(org, repo, stateFilter, query, oldest)}>Older intents →</a>
        </nav>
      )}
    </div>
  );
}

function issueListHref(org: string, repo: string, state: string, query: string, before?: number): string {
  const params = new URLSearchParams();
  if (state !== "all") params.set("state", state);
  if (query) params.set("q", query);
  if (before !== undefined) params.set("before", String(before));
  const search = params.toString();
  return `/${org}/${repo}/issues${search ? `?${search}` : ""}`;
}

function statusLabel(status: string): string {
  const labels: Record<string, string> = {
    open: "Open",
    in_progress: "In progress",
    in_review: "In review",
    merge_ready: "Ready to merge",
    done: "Done",
    closed: "Closed",
  };
  return labels[status] ?? status.replaceAll("_", " ");
}

function timeAgo(iso: string): string {
  const seconds = Math.max(1, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (seconds < 60) return "just now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  if (seconds < 604800) return `${Math.floor(seconds / 86400)}d ago`;
  return new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}
