import { findVisibleRepo } from "@/server/authz";
import { listBranchesDb, resolveBranchSha, repoCommits } from "@/server/api";
import { repoGitDir, listTags } from "@forge/git";
import Link from "next/link";
import { ArrowRight, GitBranch, GitCommitHorizontal, GitCompareArrows, Tag } from "lucide-react";

export const dynamic = "force-dynamic";

interface PageProps {
  params: Promise<{ org: string; repo: string }>;
  searchParams: Promise<{ ref?: string }>;
}

export default async function CommitsPage({ params, searchParams }: PageProps) {
  const { org, repo } = await params;
  const { ref: refParam } = await searchParams;
  const info = await findVisibleRepo(org, repo);
  if (!info) return <div className="text-[var(--text-dim)]">not found</div>;
  const gitDir = repoGitDir(org, repo);

  const branches = await listBranchesDb(info.repoId);
  const branch = refParam && branches.includes(refParam) ? refParam : info.defaultBranch;
  const sha = await resolveBranchSha(gitDir, branch, info.defaultBranch);
  const [commits, tags] = await Promise.all([
    sha ? repoCommits(gitDir, sha, 100) : [],
    listTags(gitDir),
  ]);
  const tagBySha = new Map(tags.map((t) => [t.sha, t.name]));

  return (
    <div className="history-page">
      <header className="page-heading history-heading">
        <div>
          <h1>Commit history</h1>
          <p>{commits.length ? <>{commits.length === 100 ? "Latest 100 commits" : `${commits.length} ${commits.length === 1 ? "commit" : "commits"}`} on <code className="mono">{branch}</code></> : `No commits on ${branch} yet.`}</p>
        </div>
        <div className="history-controls">
          <Link href={`/${org}/${repo}/compare`} className="btn"><GitCompareArrows size={14} aria-hidden="true" />Compare</Link>
          <form action={`/${org}/${repo}/commits`} method="get" className="history-branch-form">
            <label className="sr-only" htmlFor="commit-branch">Select branch</label>
            <GitBranch size={14} aria-hidden="true" />
            <select id="commit-branch" name="ref" defaultValue={branch} className="input">
              {(branches.length ? branches : [branch]).map((name) => <option key={name} value={name}>{name}</option>)}
            </select>
            <button className="btn" type="submit">View</button>
          </form>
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
          <h2>No commits on this branch</h2>
          <p>Push a commit to <code className="mono">{branch}</code> to start the repository history.</p>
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
    </div>
  );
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
