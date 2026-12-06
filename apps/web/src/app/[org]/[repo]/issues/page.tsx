import { findVisibleRepo } from "@/server/authz";
import Link from "next/link";
import { listIntentsPage } from "@/server/api";
import { ArrowRight, CheckCircle2, CircleDot, Clock3, GitBranch, Plus, Search, Sparkles, Tag } from "lucide-react";

export const dynamic = "force-dynamic";

const PAGE_SIZE = 30;

export default async function IssuesPage({ params, searchParams }: {
  params: Promise<{ org: string; repo: string }>;
  searchParams: Promise<{ before?: string; after?: string; state?: string; q?: string }>;
}) {
  const { org, repo } = await params;
  const { before, after, state, q } = await searchParams;
  const beforeNum = before && /^\d+$/.test(before) ? Number(before) : undefined;
  const afterNum = after && /^\d+$/.test(after) ? Number(after) : undefined;
  const stateFilter = state === "open" || state === "closed" ? state : "all";
  const query = (q ?? "").trim().slice(0, 100);
  const info = await findVisibleRepo(org, repo);
  if (!info) return <div className="text-[var(--text-dim)]">not found</div>;
  const page = await listIntentsPage(info.repoId, { before: beforeNum, after: afterNum, state: stateFilter, query, limit: PAGE_SIZE });
  const pageIntents = page.items;
  const newest = pageIntents[0]?.number;
  const oldest = pageIntents[pageIntents.length - 1]?.number;
  const activeCount = page.counts.open;
  const closedCount = page.counts.closed;
  const resultCount = stateFilter === "open" ? activeCount : stateFilter === "closed" ? closedCount : page.counts.all;
  const plannedCount = pageIntents.filter((intent) => intent.hasPlan).length;
  const hasFilters = stateFilter !== "all" || query.length > 0;
  const intents = pageIntents;

  return (
    <div className="intent-page">
      <header className="page-heading intent-heading">
        <div>
          <h1>Issues</h1>
          <p>Report bugs, propose changes, and track work through planning and review.</p>
        </div>
        <a href={`/${org}/${repo}/issues/new`} className="btn btn-primary"><Plus size={15} aria-hidden="true" />New issue</a>
      </header>

      <div className="repo-list-toolbar">
        <nav className="repo-list-filters" aria-label="Issue filters">
          {[
            { value: "all", label: "All", count: page.counts.all },
            { value: "open", label: "Open", count: activeCount },
            { value: "closed", label: "Closed", count: closedCount },
          ].map((filter) => (
            <a
              key={filter.value}
              href={issueListHref(org, repo, filter.value, query)}
              aria-current={stateFilter === filter.value ? "page" : undefined}
              className={`repo-list-filter${stateFilter === filter.value ? " is-active" : ""}`}
            >
              <span>{filter.label}</span><span className="repo-list-filter-count">{filter.count}</span>
            </a>
          ))}
        </nav>
        <form action={`/${org}/${repo}/issues`} method="get" role="search" className="repo-list-search">
          <Search size={15} aria-hidden="true" />
          <input type="search" name="q" defaultValue={query} maxLength={100} aria-label="Search issues in this repository" placeholder="Search issues" />
          {stateFilter !== "all" && <input type="hidden" name="state" value={stateFilter} />}
          {query && <a className="btn" href={issueListHref(org, repo, stateFilter, "")} aria-label="Clear issue search">Clear</a>}
          <button type="submit" className="btn">Search</button>
        </form>
      </div>

      {pageIntents.length > 0 && (
        <div className="intent-summary" aria-label="Issue counts on this page">
          <span><Sparkles size={14} aria-hidden="true" /><strong>{plannedCount}</strong> with a plan</span>
          {(beforeNum !== undefined || afterNum !== undefined || pageIntents.length < resultCount) && <span className="intent-summary-note">Plan count for this page</span>}
        </div>
      )}

      {intents.length === 0 ? (
        <div className="intent-empty card">
          <span className="intent-empty-icon"><CircleDot size={22} aria-hidden="true" /></span>
          <h2>{resultCount === 0 && hasFilters ? "No issues match these filters" : beforeNum || afterNum ? "No issues on this page" : "No issues yet"}</h2>
          <p>{resultCount === 0 && hasFilters
            ? "Try another search or status, or clear the current filters."
            : beforeNum || afterNum ? "There are no matching issues at this position." : "Create an issue to plan work, propose changes, or track a bug through review."}</p>
          {resultCount === 0 && hasFilters && <a href={issueListHref(org, repo, "all", "")} className="intent-text-link">Clear issue filters<ArrowRight size={14} aria-hidden="true" /></a>}
          {resultCount === 0 && !hasFilters && <a href={`/${org}/${repo}/issues/new`} className="btn btn-primary"><Plus size={15} aria-hidden="true" />Create an issue</a>}
          {resultCount > 0 && (beforeNum || afterNum) && <a href={`/${org}/${repo}/issues`} className="intent-text-link">Return to the latest issues<ArrowRight size={14} aria-hidden="true" /></a>}
        </div>
      ) : (
        <section className="intent-list card" aria-label="Repository issues">
          {intents.map((intent) => {
            const completed = intent.status === "done" || intent.status === "closed";
            return (
              <Link key={intent.id} href={`/${org}/${repo}/issues/${intent.number}`} prefetch={false} className="intent-list-row">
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
              </Link>
            );
          })}
        </section>
      )}

      {(page.hasNewer || page.hasOlder) && (
        <nav aria-label="Issue pages" className="intent-pagination">
          {page.hasNewer && newest !== undefined ? <a href={issueListHref(org, repo, stateFilter, query, { after: newest })}>← Newer issues</a> : <span />}
          {page.hasOlder && oldest !== undefined && <a href={issueListHref(org, repo, stateFilter, query, { before: oldest })}>Older issues →</a>}
        </nav>
      )}
    </div>
  );
}

function issueListHref(org: string, repo: string, state: string, query: string, cursor?: { before?: number; after?: number }): string {
  const params = new URLSearchParams();
  if (state !== "all") params.set("state", state);
  if (query) params.set("q", query);
  if (cursor?.before !== undefined) params.set("before", String(cursor.before));
  if (cursor?.after !== undefined) params.set("after", String(cursor.after));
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
