import {
  Activity, ArrowRight, CheckCircle2, Clock3, FolderGit2, GitBranch, GitCommitHorizontal,
  GitMerge, GitPullRequest, Globe2, LockKeyhole, Plus, Search, Tag,
} from "lucide-react";
import { ForgeMark } from "@/components/ForgeBrand";
import { listReposPage, recentActivity } from "@/server/api";
import { currentUser } from "@/server/session";
import { encodeRepoCursor, parseRepoCursor } from "@/server/repo-cursor";

export const dynamic = "force-dynamic";

const PAGE_SIZE = 30;

function pageHref(cursor: Parameters<typeof encodeRepoCursor>[0], direction: "older" | "newer", query: string): string {
  const params = new URLSearchParams({ direction, cursor: encodeRepoCursor(cursor) });
  if (query) params.set("q", query);
  return `/?${params.toString()}`;
}

export default async function Dashboard({ searchParams }: {
  searchParams: Promise<{ cursor?: string; direction?: string; q?: string }>;
}) {
  const params = await searchParams;
  const user = await currentUser();
  const cursor = parseRepoCursor(params.cursor);
  const direction = cursor && params.direction === "newer" ? "newer" : "older";
  const query = (params.q ?? "").trim().slice(0, 100);
  const [repoPage, activity] = await Promise.all([
    listReposPage(user?.id ?? null, { cursor, direction, limit: PAGE_SIZE }),
    recentActivity(15, user?.id ?? null),
  ]);
  const pageRepos = repoPage.repos;
  const normalizedQuery = query.toLocaleLowerCase();
  const repos = normalizedQuery
    ? pageRepos.filter((repo) =>
        repo.orgSlug.toLocaleLowerCase().includes(normalizedQuery)
        || repo.name.toLocaleLowerCase().includes(normalizedQuery)
        || (repo.description ?? "").toLocaleLowerCase().includes(normalizedQuery))
    : pageRepos;
  const openPullRequests = pageRepos.reduce((total, repo) => total + repo.openPrCount, 0);
  const openIntents = pageRepos.reduce((total, repo) => total + repo.openIntentCount, 0);
  const firstName = user?.name.trim().split(/\s+/)[0];

  return (
    <div className="workspace-page">
      <section className="workspace-hero">
        <div className="workspace-hero-copy">
          <span className="workspace-eyebrow"><ForgeMark size={17} /> Code collaboration, in one place</span>
          <h1>{user ? `Welcome back${firstName ? `, ${firstName}` : ""}` : "Explore Forge"}</h1>
          <p>{user
            ? "Pick up where your team left off, or start something new."
            : "Browse public repositories and recent project activity. Sign in to create or manage repositories."}</p>
          <div className="workspace-hero-actions">
            <a href={user ? "/new" : "/login?next=%2Fnew"} className="btn btn-primary">
              <Plus size={16} aria-hidden="true" />{user ? "New repository" : "Sign in to create"}
            </a>
            <a href="/search" className="btn"><Search size={15} aria-hidden="true" />Search code</a>
          </div>
        </div>
        <div className="workspace-hero-art" aria-hidden="true">
          <span className="workspace-art-orbit workspace-art-orbit-outer" />
          <span className="workspace-art-orbit workspace-art-orbit-inner" />
          <span className="workspace-art-core"><ForgeMark size={54} /></span>
          <span className="workspace-art-node workspace-art-node-one"><GitBranch size={15} /></span>
          <span className="workspace-art-node workspace-art-node-two"><GitPullRequest size={15} /></span>
          <span className="workspace-art-node workspace-art-node-three"><GitCommitHorizontal size={15} /></span>
        </div>
      </section>

      <section className="workspace-stats" aria-label="Workspace summary">
        <div className="workspace-stat-card">
          <span className="workspace-stat-icon"><Globe2 size={17} aria-hidden="true" /></span>
          <span className="workspace-stat-copy"><strong>{pageRepos.length}</strong><span>Repositories on this page</span></span>
        </div>
        <div className="workspace-stat-card">
          <span className="workspace-stat-icon workspace-stat-purple"><GitPullRequest size={17} aria-hidden="true" /></span>
          <span className="workspace-stat-copy"><strong>{openPullRequests}</strong><span>Open PRs on this page</span></span>
        </div>
        <div className="workspace-stat-card">
          <span className="workspace-stat-icon workspace-stat-green"><CheckCircle2 size={17} aria-hidden="true" /></span>
          <span className="workspace-stat-copy"><strong>{openIntents}</strong><span>Active intents on this page</span></span>
        </div>
      </section>

      <div className="workspace-columns">
        <section className="workspace-section" aria-labelledby="repositories-heading">
          <div className="workspace-section-heading">
            <div>
              <h2 id="repositories-heading"><span className="workspace-heading-icon"><GitBranch size={17} aria-hidden="true" /></span>Repositories</h2>
              <p>{query
                ? `${repos.length} of ${pageRepos.length} repositories on this page match.`
                : pageRepos.length === 0 ? "Projects you can access will appear here." : "Your latest projects, ready to pick up."}</p>
            </div>
            <a className="workspace-text-link" href={user ? "/new" : "/search"}>{user ? "Create repository" : "Explore code"}<ArrowRight size={14} aria-hidden="true" /></a>
          </div>

          <div className="workspace-repository-toolbar">
            <form action="/" method="get" role="search" className="repo-list-search">
              <Search size={14} aria-hidden="true" />
              <input type="search" name="q" defaultValue={query} maxLength={100} placeholder="Filter these repositories" aria-label="Search repositories on this page" />
              <button type="submit" className="btn">Search</button>
            </form>
            {query && <a className="workspace-text-link" href="/" aria-label="Clear repository search">Clear search</a>}
          </div>

          {pageRepos.length === 0 && !cursor ? (
            <div className="workspace-empty card">
              <span className="workspace-empty-icon"><ForgeMark size={30} /></span>
              <h3>No repositories to show</h3>
              <p>{user ? "Create your first repository, then push a commit to get started." : "There are no public repositories yet. Sign in to create a project or search code you can access."}</p>
              <a href={user ? "/new" : "/login?next=%2Fnew"} className="btn btn-primary"><Plus size={15} aria-hidden="true" />{user ? "Create a repository" : "Sign in to create"}</a>
            </div>
          ) : pageRepos.length > 0 && repos.length === 0 ? (
            <div className="workspace-empty card">
              <span className="workspace-empty-icon"><Search size={22} aria-hidden="true" /></span>
              <h3>No repositories match this search</h3>
              <p>Try a different name, owner, or description.</p>
              <a className="workspace-text-link" href="/" aria-label="Clear repository search">Clear search<ArrowRight size={14} aria-hidden="true" /></a>
            </div>
          ) : pageRepos.length === 0 ? (
            <div className="workspace-empty card">
              <h3>You’ve reached the end</h3>
              <p>There are no repositories on this page.</p>
              <a className="workspace-text-link" href="/">Return to the newest repositories<ArrowRight size={14} aria-hidden="true" /></a>
            </div>
          ) : (
            <div className="workspace-repository-list">
              {repos.map((repo) => (
                <a key={repo.id} href={`/${repo.orgSlug}/${repo.name}`} className="workspace-repository card">
                  <span className="workspace-repository-icon"><FolderGit2 size={19} aria-hidden="true" /></span>
                  <span className="workspace-repository-main">
                    <span className="workspace-repository-title">
                      <span className="workspace-repository-name">{repo.orgSlug}<span aria-hidden="true">/</span><strong>{repo.name}</strong></span>
                      <span className="badge">{repo.visibility === "public" ? <Globe2 size={11} aria-hidden="true" /> : <LockKeyhole size={11} aria-hidden="true" />}{repo.visibility}</span>
                    </span>
                    <span className="workspace-repository-description">{repo.description || "No description provided."}</span>
                    <span className="workspace-repository-meta">
                      <span><GitBranch size={13} aria-hidden="true" />{repo.defaultBranch}</span>
                      <span><Clock3 size={13} aria-hidden="true" />Updated {timeAgo(repo.updatedAt)}</span>
                    </span>
                  </span>
                  <span className="workspace-repository-counts">
                    {repo.openPrCount > 0 && <span className="workspace-count workspace-count-purple"><GitPullRequest size={13} aria-hidden="true" />{repo.openPrCount} open</span>}
                    {repo.openIntentCount > 0 && <span className="workspace-count workspace-count-green"><CheckCircle2 size={13} aria-hidden="true" />{repo.openIntentCount} active</span>}
                  </span>
                  <ArrowRight className="workspace-repository-arrow" size={16} aria-hidden="true" />
                </a>
              ))}
            </div>
          )}
          {pageRepos.length > 0 && (repoPage.hasNewer || repoPage.hasOlder) && (
            <nav aria-label="Repository pages" className="workspace-pagination">
              {repoPage.hasNewer && repoPage.newerCursor ? <a href={pageHref(repoPage.newerCursor, "newer", query)}>← Newer repositories</a> : <span />}
              {repoPage.hasOlder && repoPage.olderCursor ? <a href={pageHref(repoPage.olderCursor, "older", query)}>Older repositories →</a> : <span />}
            </nav>
          )}
        </section>

        <aside className="workspace-section workspace-activity-section" aria-labelledby="activity-heading">
          <div className="workspace-section-heading">
            <div>
              <h2 id="activity-heading"><span className="workspace-heading-icon workspace-heading-activity"><Activity size={17} aria-hidden="true" /></span>Recent activity</h2>
              <p>Changes across repositories you can access.</p>
            </div>
          </div>
          <div className="workspace-activity card">
            {activity.length === 0 ? (
              <div className="workspace-activity-empty">
                <span className="workspace-activity-empty-icon"><Activity size={20} aria-hidden="true" /></span>
                <strong>Nothing new yet</strong>
                <span>Pull requests, intents, and releases will show up here.</span>
              </div>
            ) : (
              activity.map((entry) => {
                const title = typeof entry.data?.title === "string" ? entry.data.title : null;
                const number = typeof entry.data?.number === "number" ? entry.data.number : null;
                const repoPath = `${entry.orgSlug}/${entry.repoName}`;
                const href = entry.type.startsWith("pr_") && number !== null
                  ? `/${repoPath}/pulls/${number}`
                  : entry.type.startsWith("intent_") && number !== null
                    ? `/${repoPath}/issues/${number}`
                    : entry.type === "release_published" ? `/${repoPath}/releases` : `/${repoPath}`;
                return (
                  <a key={entry.id} href={href} className="workspace-activity-item">
                    <span className={`workspace-activity-icon ${activityTone(entry.type)}`}>{activityIcon(entry.type)}</span>
                    <span className="workspace-activity-copy">
                      <span className="workspace-activity-line"><strong>{entry.actorName ?? "Someone"}</strong> {activityLabel(entry.type)}</span>
                      {title && <span className="workspace-activity-title">{title}</span>}
                      <span className="workspace-activity-meta"><span>{repoPath}</span><span aria-hidden="true">·</span><time dateTime={entry.createdAt.toISOString()}>{timeAgo(entry.createdAt.toISOString())}</time></span>
                    </span>
                    <ArrowRight className="workspace-activity-arrow" size={14} aria-hidden="true" />
                  </a>
                );
              })
            )}
            {activity.length > 0 && <div className="workspace-activity-footer"><Activity size={13} aria-hidden="true" />Latest project events</div>}
          </div>
        </aside>
      </div>
    </div>
  );
}

function activityIcon(type: string) {
  if (type === "pr_merged") return <GitMerge size={15} aria-hidden="true" />;
  if (type.startsWith("pr_")) return <GitPullRequest size={15} aria-hidden="true" />;
  if (type.startsWith("intent_")) return <CheckCircle2 size={15} aria-hidden="true" />;
  if (type === "release_published") return <Tag size={15} aria-hidden="true" />;
  if (type === "branch_deleted") return <GitBranch size={15} aria-hidden="true" />;
  return <GitCommitHorizontal size={15} aria-hidden="true" />;
}

function activityTone(type: string): string {
  if (type.startsWith("pr_")) return type === "pr_merged" ? "is-purple" : "is-blue";
  if (type.startsWith("intent_")) return "is-green";
  if (type === "release_published") return "is-yellow";
  return "is-neutral";
}

function activityLabel(type: string): string {
  const labels: Record<string, string> = {
    pr_opened: "opened a pull request",
    pr_merged: "merged a pull request",
    pr_closed: "closed a pull request",
    pr_reopened: "reopened a pull request",
    pr_approved: "approved a pull request",
    pr_changes_requested: "requested changes on a pull request",
    review_requested: "requested a review",
    release_published: "published a release",
    intent_created: "created an intent",
    intent_scaffolded: "started work on an intent",
    intent_closed: "closed an intent",
    intent_reopened: "reopened an intent",
    branch_deleted: "deleted a branch",
  };
  return labels[type] ?? "updated the repository";
}

function timeAgo(iso: string | null): string {
  if (!iso) return "recently";
  const seconds = Math.max(1, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (seconds < 60) return "just now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  if (seconds < 604800) return `${Math.floor(seconds / 86400)}d ago`;
  return new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}
