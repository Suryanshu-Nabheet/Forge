import { findVisibleRepo } from "@/server/authz";
import Link from "next/link";
import { listPrsPage } from "@/server/api";
import { prRiskColor } from "@/components/risk";
import { ArrowRight, CheckCircle2, ChevronRight, Clock3, GitMerge, GitPullRequest, Search, XCircle } from "lucide-react";

export const dynamic = "force-dynamic";

const PAGE_SIZE = 30;

export default async function PullsPage({ params, searchParams }: {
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
  const page = await listPrsPage(info.repoId, { before: beforeNum, after: afterNum, state: stateFilter, query, limit: PAGE_SIZE });
  const pagePrs = page.items;
  const newest = pagePrs[0]?.number;
  const oldest = pagePrs[pagePrs.length - 1]?.number;
  const openCount = page.counts.open;
  const closedCount = page.counts.closed;
  const resultCount = stateFilter === "open" ? openCount : stateFilter === "closed" ? closedCount : page.counts.all;
  const hasFilters = stateFilter !== "all" || query.length > 0;
  const prs = pagePrs;

  return (
    <div className="pulls-page">
      <div className="page-heading pull-list-heading">
        <div>
          <h1>Pull requests</h1>
          <p>Review proposed changes and follow their progress into the default branch.</p>
        </div>
        <a href={`/${org}/${repo}/pulls/new`} className="btn btn-primary"><GitPullRequest size={15} aria-hidden="true" />New pull request</a>
      </div>
      <div className="pull-list-summary" aria-label="Pull request counts for matching results">
        <span className="pull-summary-open"><GitPullRequest size={15} aria-hidden="true" /><strong>{openCount}</strong> open</span>
        <span className="pull-summary-closed"><CheckCircle2 size={15} aria-hidden="true" /><strong>{closedCount}</strong> closed or merged</span>
      </div>
      <div className="repo-list-toolbar">
        <nav className="repo-list-filters" aria-label="Pull request filters">
          {[
            { value: "all", label: "All", count: page.counts.all },
            { value: "open", label: "Open", count: openCount },
            { value: "closed", label: "Closed", count: closedCount },
          ].map((filter) => (
            <a
              key={filter.value}
              href={pullListHref(org, repo, filter.value, query)}
              aria-current={stateFilter === filter.value ? "page" : undefined}
              className={`repo-list-filter${stateFilter === filter.value ? " is-active" : ""}`}
            >
              <span>{filter.label}</span><span className="repo-list-filter-count">{filter.count}</span>
            </a>
          ))}
        </nav>
        <form action={`/${org}/${repo}/pulls`} method="get" role="search" className="repo-list-search">
          <Search size={15} aria-hidden="true" />
          <input type="search" name="q" defaultValue={query} maxLength={100} aria-label="Search pull requests in this repository" placeholder="Search pull requests" />
          {stateFilter !== "all" && <input type="hidden" name="state" value={stateFilter} />}
          {query && <a className="btn" href={pullListHref(org, repo, stateFilter, "")} aria-label="Clear pull request search">Clear</a>}
          <button type="submit" className="btn">Search</button>
        </form>
      </div>
      <div className="pull-list card">
        {pagePrs.length === 0 && resultCount === 0 && (
          <div className="pull-list-empty">
            <span className="pull-empty-icon">{hasFilters ? <Search size={22} aria-hidden="true" /> : <GitPullRequest size={22} aria-hidden="true" />}</span>
            <h2>{hasFilters ? "No pull requests match these filters" : "No pull requests yet"}</h2>
            <p>{hasFilters ? "Try another search or status, or clear the current filters." : "Open a pull request to propose changes for review. You can also push a branch linked to an intent."}</p>
            {hasFilters
              ? <a href={pullListHref(org, repo, "all", "")} className="btn">Clear pull request filters</a>
              : <a href={`/${org}/${repo}/pulls/new`} className="btn btn-primary"><GitPullRequest size={15} aria-hidden="true" />New pull request</a>}
          </div>
        )}
        {pagePrs.length === 0 && resultCount > 0 && (
          <div className="pull-list-empty">
            <span className="pull-empty-icon"><GitPullRequest size={22} aria-hidden="true" /></span>
            <h2>No pull requests on this page</h2>
            <p>There are no matching pull requests at this position.</p>
            <a href={`/${org}/${repo}/pulls`} className="btn">Return to the latest pull requests</a>
          </div>
        )}
        {prs.map((p) => (
          <Link key={p.id} href={`/${org}/${repo}/pulls/${p.number}`} prefetch={false} className="pull-list-row">
            <span className={`pull-status-icon ${p.status === "open" ? "is-open" : p.status === "merged" ? "is-merged" : "is-closed"}`}>
              {p.status === "open" ? <GitPullRequest size={18} aria-hidden="true" /> : p.status === "merged" ? <GitMerge size={18} aria-hidden="true" /> : <XCircle size={18} aria-hidden="true" />}
            </span>
            <span className="pull-list-main">
              <span className="pull-list-title"><strong>{p.title}</strong><span className="pull-list-number">#{p.number}</span></span>
              <span className="pull-list-meta">{p.authorName}<span aria-hidden="true">·</span><Clock3 size={12} aria-hidden="true" /><time dateTime={p.createdAt}>{timeAgo(p.createdAt)}</time></span>
            </span>
            <span className="pull-list-details">
              <span className={`pull-status-pill ${p.status === "open" ? "is-open" : p.status === "merged" ? "is-merged" : "is-closed"}`}>
                {p.status === "open" ? "Open" : p.status === "merged" ? "Merged" : "Closed"}
              </span>
              <span className="pull-branch-flow"><code>{p.headBranch}</code><ArrowRight size={13} aria-hidden="true" /><code>{p.baseBranch}</code></span>
              {p.riskScore !== null && <span className={`pull-risk ${prRiskColor(p.riskScore)}`}>Risk {Math.round(p.riskScore)} <span>· {p.reviewMode ?? "unrated"}</span></span>}
            </span>
            <ChevronRight className="pull-list-chevron" size={17} aria-hidden="true" />
          </Link>
        ))}
      </div>
      {(page.hasNewer || page.hasOlder) && (
        <div className="pull-pagination">
          {page.hasNewer && newest !== undefined ? (
            <a className="text-[var(--accent)] hover:underline"
              href={pullListHref(org, repo, stateFilter, query, { after: newest })}>← Newer pull requests</a>
          ) : <span />}
          {page.hasOlder && oldest !== undefined && <a className="text-[var(--accent)] hover:underline"
            href={pullListHref(org, repo, stateFilter, query, { before: oldest })}>Older pull requests →</a>}
        </div>
      )}
    </div>
  );
}

function pullListHref(org: string, repo: string, state: string, query: string, cursor?: { before?: number; after?: number }): string {
  const params = new URLSearchParams();
  if (state !== "all") params.set("state", state);
  if (query) params.set("q", query);
  if (cursor?.before !== undefined) params.set("before", String(cursor.before));
  if (cursor?.after !== undefined) params.set("after", String(cursor.after));
  const search = params.toString();
  return `/${org}/${repo}/pulls${search ? `?${search}` : ""}`;
}

function timeAgo(iso: string): string {
  const s = Math.max(1, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}
