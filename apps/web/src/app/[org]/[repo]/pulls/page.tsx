import { findVisibleRepo } from "@/server/authz";
import { listPrs } from "@/server/api";
import { prRiskColor } from "@/components/risk";
import { ArrowRight, CheckCircle2, ChevronRight, Clock3, GitMerge, GitPullRequest, XCircle } from "lucide-react";

export const dynamic = "force-dynamic";

const PAGE_SIZE = 30;

export default async function PullsPage({ params, searchParams }: {
  params: Promise<{ org: string; repo: string }>;
  searchParams: Promise<{ before?: string }>;
}) {
  const { org, repo } = await params;
  const { before } = await searchParams;
  const beforeNum = before && /^\d+$/.test(before) ? Number(before) : undefined;
  const info = await findVisibleRepo(org, repo);
  if (!info) return <div className="text-[var(--text-dim)]">not found</div>;
  const prs = await listPrs(info.repoId, beforeNum, PAGE_SIZE);
  const newest = prs[0]?.number;
  const oldest = prs[prs.length - 1]?.number;
  const open = prs.filter((p) => p.status === "open");
  const closed = prs.filter((p) => p.status !== "open");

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
        <span className="pull-summary-open"><GitPullRequest size={15} aria-hidden="true" /><strong>{open.length}</strong> open</span>
        <span className="pull-summary-closed"><CheckCircle2 size={15} aria-hidden="true" /><strong>{closed.length}</strong> closed or merged</span>
        {prs.length === PAGE_SIZE && <span className="pull-summary-note">Counts for this page</span>}
      </div>
      <div className="pull-list card">
        {prs.length === 0 && (
          <div className="pull-list-empty">
            <span className="pull-empty-icon"><GitPullRequest size={22} aria-hidden="true" /></span>
            <h2>No pull requests yet</h2>
            <p>Open a pull request to propose changes for review. You can also push a branch linked to an intent.</p>
            <a href={`/${org}/${repo}/pulls/new`} className="btn btn-primary"><GitPullRequest size={15} aria-hidden="true" />New pull request</a>
          </div>
        )}
        {[...open, ...closed].map((p) => (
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
      {prs.length === PAGE_SIZE && oldest !== undefined && (
        <div className="pull-pagination">
          {beforeNum ? (
            <a className="text-[var(--accent)] hover:underline"
              href={`/${org}/${repo}/pulls?before=${newest}`}>→ newer</a>
          ) : <span />}
          <a className="text-[var(--accent)] hover:underline"
            href={`/${org}/${repo}/pulls?before=${oldest}`}>older →</a>
        </div>
      )}
    </div>
  );
}

function timeAgo(iso: string): string {
  const s = Math.max(1, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}
