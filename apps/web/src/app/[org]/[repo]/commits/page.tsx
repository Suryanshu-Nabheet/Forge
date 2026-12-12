import { findVisibleRepo } from "@/server/authz";
import { branchExistsDb, countBranchesDb, resolveBranchSha, repoCommits } from "@/server/api";
import { repoGitDir, listTags } from "@forge/git";
import { BranchSwitcher } from "@/components/BranchSwitcher";
import Link from "next/link";
import { ArrowRight, GitCommitHorizontal, GitCompareArrows, Tag } from "lucide-react";

export const dynamic = "force-dynamic";

interface PageProps {
  params: Promise<{ org: string; repo: string }>;
  searchParams: Promise<{ ref?: string; page?: string }>;
}

const PAGE_SIZE = 100;
const MAX_PAGE = 1_001;

export default async function CommitsPage({ params, searchParams }: PageProps) {
  const { org, repo } = await params;
  const { ref: refParam, page: pageParam } = await searchParams;
  const requestedPage = pageParam && /^\d+$/.test(pageParam) ? Number(pageParam) : 1;
  const pageNumber = Number.isSafeInteger(requestedPage) ? Math.min(Math.max(requestedPage, 1), MAX_PAGE) : 1;
  const skip = (pageNumber - 1) * PAGE_SIZE;
  const info = await findVisibleRepo(org, repo);
  if (!info) return <div className="text-[var(--text-dim)]">not found</div>;
  const gitDir = repoGitDir(org, repo);

  const [requestedBranchExists, branchCount] = await Promise.all([
    refParam ? branchExistsDb(info.repoId, refParam) : Promise.resolve(false),
    countBranchesDb(info.repoId),
  ]);
  const branch = refParam && requestedBranchExists ? refParam : info.defaultBranch;
  const sha = await resolveBranchSha(gitDir, branch, info.defaultBranch);
  const [pageCommits, tags] = await Promise.all([
    sha ? repoCommits(gitDir, sha, PAGE_SIZE + 1, skip) : [],
    listTags(gitDir),
  ]);
  const hasOlder = pageCommits.length > PAGE_SIZE;
  const commits = pageCommits.slice(0, PAGE_SIZE);
  const hasNewer = pageNumber > 1;
  const tagBySha = new Map(tags.map((t) => [t.sha, t.name]));
  const rangeStart = skip + 1;
  const rangeEnd = skip + commits.length;
  const historySummary = commits.length === 0
    ? pageNumber > 1 ? `No commits are available at this position on ${branch}.` : `No commits on ${branch} yet.`
    : pageNumber === 1
      ? `${hasOlder ? "Latest " : ""}${commits.length} ${commits.length === 1 ? "commit" : "commits"} on ${branch}.`
      : `Commits ${rangeStart}–${rangeEnd} on ${branch}.`;

  return (
    <div className="history-page">
      <header className="page-heading history-heading">
        <div>
          <h1>Commit history</h1>
          <p>{historySummary}</p>
        </div>
        <div className="history-controls">
          <Link href={`/${org}/${repo}/compare`} className="btn"><GitCompareArrows size={14} aria-hidden="true" />Compare</Link>
          <BranchSwitcher org={org} repo={repo} branch={branch} branchCount={branchCount} path="" destination={`/${org}/${repo}/commits`} />
        </div>
      </header>

      {tags.length > 0 && (
        <section className="history-tags" aria-label="Repository tags">
          <div className="history-subheading"><Tag size={15} aria-hidden="true" /><h2>Tags</h2><span>{tags.length}</span></div>
          <div className="history-tag-list">
            {tags.slice(0, 10).map((tag) => (
              <Link key={tag.name} href={`/${org}/${repo}/commits/${tag.sha}`} className="history-tag">
                <Tag size={12} aria-hidden="true" />{tag.name}
              </Link>
            ))}
            {tags.length > 10 && <span className="history-tag-more">and {tags.length - 10} more</span>}
          </div>
        </section>
      )}

      {commits.length === 0 ? (
        <div className="history-empty card">
          <span className="history-empty-icon"><GitCommitHorizontal size={22} aria-hidden="true" /></span>
          <h2>{pageNumber > 1 ? "No commits on this page" : "No commits on this branch"}</h2>
          <p>{pageNumber > 1 ? "There are no commits at this position in the branch history." : <>Push a commit to <code className="mono">{branch}</code> to start the repository history.</>}</p>
          {pageNumber > 1 && <Link className="history-page-link" href={historyPageHref(org, repo, branch, 1)}>Return to latest commits<ArrowRight size={14} aria-hidden="true" /></Link>}
        </div>
      ) : (
        <section className="history-list card" aria-label={`Commits on ${branch}`}>
          <div className="history-list-heading"><GitCommitHorizontal size={15} aria-hidden="true" /><span>Commits on <code className="mono">{branch}</code></span></div>
          {commits.map((commit) => {
            const tag = tagBySha.get(commit.sha);
            return (
              <Link key={commit.sha} href={`/${org}/${repo}/commits/${commit.sha}`} className="commit-list-row">
                <span className="commit-list-icon"><GitCommitHorizontal size={17} aria-hidden="true" /></span>
                <span className="commit-list-main">
                  <strong className="commit-list-title">{firstLine(commit.message)}</strong>
                  <span className="commit-list-meta">
                    <span className="commit-avatar">{initials(commit.authorName)}</span>
                    <span>{commit.authorName}</span><span aria-hidden="true">·</span>
                    <time dateTime={commit.authoredAt} title={new Date(commit.authoredAt).toLocaleString()}>{timeAgo(commit.authoredAt)}</time>
                    {tag && <span className="commit-tag-badge"><Tag size={11} aria-hidden="true" />{tag}</span>}
                  </span>
                </span>
                <code className="commit-list-sha" title={commit.sha}>{commit.sha.slice(0, 7)}</code>
                <ArrowRight className="commit-list-arrow" size={15} aria-hidden="true" />
              </Link>
            );
          })}
        </section>
      )}

      {(hasNewer || hasOlder) && (
        <nav aria-label="Commit history pages" className="history-pagination">
          {hasNewer ? <Link href={historyPageHref(org, repo, branch, pageNumber - 1)}>← Newer commits</Link> : <span />}
          {hasOlder ? <Link href={historyPageHref(org, repo, branch, pageNumber + 1)}>Older commits →</Link> : <span />}
        </nav>
      )}
    </div>
  );
}

function historyPageHref(org: string, repo: string, branch: string, page: number): string {
  const params = new URLSearchParams({ ref: branch });
  if (page > 1) params.set("page", String(page));
  return `/${org}/${repo}/commits?${params.toString()}`;
}

function firstLine(message: string): string {
  return message.split("\n")[0] ?? message;
}

function initials(name: string): string {
  return name.split(/\s+/).filter(Boolean).slice(0, 2).map((part) => part[0]?.toUpperCase()).join("") || "?";
}

function timeAgo(iso: string): string {
  const seconds = Math.max(1, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (seconds < 60) return "just now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  if (seconds < 604800) return `${Math.floor(seconds / 86400)}d ago`;
  return new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}
