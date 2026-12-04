import { findVisibleRepo } from "@/server/authz";
import { listPrs } from "@/server/api";
import { prRiskColor } from "@/components/risk";
import { ArrowRight, CheckCircle2, ChevronRight, Clock3, GitMerge, GitPullRequest, Search, XCircle } from "lucide-react";

export const dynamic = "force-dynamic";

const PAGE_SIZE = 30;

export default async function PullsPage({ params, searchParams }: {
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
  const pagePrs = await listPrs(info.repoId, beforeNum, PAGE_SIZE);
  const newest = pagePrs[0]?.number;
  const oldest = pagePrs[pagePrs.length - 1]?.number;
  const openCount = pagePrs.filter((p) => p.status === "open").length;
  const closedCount = pagePrs.length - openCount;
  const searchText = query.toLocaleLowerCase();
  const filteredPrs = pagePrs.filter((pr) => {
    if (stateFilter === "open" && pr.status !== "open") return false;
    if (stateFilter === "closed" && pr.status === "open") return false;
    if (!searchText) return true;
    return [pr.title, pr.authorName, pr.headBranch, pr.baseBranch, pr.reviewMode ?? "", String(pr.number), pr.status]
      .join(" ").toLocaleLowerCase().includes(searchText);
  });
  const prs = [...filteredPrs.filter((p) => p.status === "open"), ...filteredPrs.filter((p) => p.status !== "open")];

  return (
    <div className="pulls-page">
      <div className="page-heading pull-list-heading">
        <div>
          <h1>Pull requests</h1>
          <p>Review proposed changes and follow their progress into the default branch.</p>
        </div>
        <a href={`/${org}/${repo}/pulls/new`} className="btn btn-primary"><GitPullRequest size={15} aria-hidden="true" />New pull request</a>
      </div>
      <div className="pull-list-summary" aria-label="Pull request counts on this page">
        <span className="pull-summary-open"><GitPullRequest size={15} aria-hidden="true" /><strong>{openCount}</strong> open</span>
        <span className="pull-summary-closed"><CheckCircle2 size={15} aria-hidden="true" /><strong>{closedCount}</strong> closed or merged</span>
        {pagePrs.length === PAGE_SIZE && <span className="pull-summary-note">Counts for this page</span>}
      </div>
      <div className="repo-list-toolbar">
        <nav className="repo-list-filters" aria-label="Pull request filters">
          {[
            { value: "all", label: "All", count: pagePrs.length },
            { value: "open", label: "Open", count: openCount },
            { value: "closed", label: "Closed", count: closedCount },
          ].map((filter) => (
            <a
              key={filter.value}
              href={pullListHref(org, repo, filter.value, query, beforeNum)}
              aria-current={stateFilter === filter.value ? "page" : undefined}
              className={`repo-list-filter${stateFilter === filter.value ? " is-active" : ""}`}
            >
              <span>{filter.label}</span><span className="repo-list-filter-count">{filter.count}</span>
            </a>
          ))}
        </nav>
        <form action={`/${org}/${repo}/pulls`} method="get" role="search" className="repo-list-search">
          <Search size={15} aria-hidden="true" />
          <input type="search" name="q" defaultValue={query} maxLength={100} aria-label="Search pull requests on this page" placeholder="Search this page" />
          {stateFilter !== "all" && <input type="hidden" name="state" value={stateFilter} />}
          {beforeNum !== undefined && <input type="hidden" name="before" value={beforeNum} />}
          <button type="submit" className="btn">Search</button>
        </form>
      </div>
      <div className="pull-list card">
        {pagePrs.length === 0 && (
          <div className="pull-list-empty">
            <span className="pull-empty-icon"><GitPullRequest size={22} aria-hidden="true" /></span>
            <h2>No pull requests yet</h2>
            <p>Open a pull request to propose changes for review. You can also push a branch linked to an intent.</p>
            <a href={`/${org}/${repo}/pulls/new`} className="btn btn-primary"><GitPullRequest size={15} aria-hidden="true" />New pull request</a>
          </div>
        )}
        {pagePrs.length > 0 && prs.length === 0 && (
          <div className="pull-list-empty">
            <span className="pull-empty-icon"><Search size={22} aria-hidden="true" /></span>
            <h2>No pull requests match these filters</h2>
            <p>Try another search or status, or clear the current filters.</p>
            <a href={pullListHref(org, repo, "all", "", beforeNum)} className="btn">Clear pull request filters</a>
          </div>
        )}
        {prs.map((p) => (
          <a key={p.id} href={`/${org}/${repo}/pulls/${p.number}`} className="pull-list-row">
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
          </a>
        ))}
      </div>
      {pagePrs.length === PAGE_SIZE && oldest !== undefined && (
        <div className="pull-pagination">
          {beforeNum ? (
            <a className="text-[var(--accent)] hover:underline"
              href={pullListHref(org, repo, stateFilter, query, newest)}>→ newer</a>
          ) : <span />}
          <a className="text-[var(--accent)] hover:underline"
            href={pullListHref(org, repo, stateFilter, query, oldest)}>older →</a>
        </div>
      )}
    </div>
  );
}

function pullListHref(org: string, repo: string, state: string, query: string, before?: number): string {
  const params = new URLSearchParams();
  if (state !== "all") params.set("state", state);
  if (query) params.set("q", query);
  if (before !== undefined) params.set("before", String(before));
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
