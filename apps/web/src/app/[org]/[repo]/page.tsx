import { findVisibleRepo } from "@/server/authz";
import Link from "next/link";
import { branchExistsDb, countBranchesDb, resolveBranchSha, repoTree, repoBlob, repoCommits } from "@/server/api";
import { repoGitDir, treePathCommits, type TreePathCommit } from "@forge/git";
import { Markdown } from "@/components/Markdown";
import { highlightCode, langFor } from "@/server/highlight";
import { CopyButton } from "@/components/CopyButton";
import { FileFinder } from "@/components/FileFinder";
import { BranchSwitcher } from "@/components/BranchSwitcher";
import { fileTreeIconKind, sortTreeEntries } from "@/components/repo-tree";
import {
  ChevronDown, ChevronRight, ChevronUp, Code2, File, FileArchive, FileAudio, FileCode2, FileImage,
  FileJson2, FileText, FileVideo, Folder, GitBranch,
  History, LockKeyhole, Globe2,
} from "lucide-react";

export const dynamic = "force-dynamic";

interface PageProps {
  params: Promise<{ org: string; repo: string }>;
  searchParams: Promise<{ ref?: string; path?: string }>;
}

export default async function CodePage({ params, searchParams }: PageProps) {
  const { org, repo } = await params;
  const { ref: branchParam, path: pathParam } = await searchParams;
  const info = await findVisibleRepo(org, repo);
  if (!info) return <div className="text-[var(--text-dim)]">not found</div>;
  const gitDir = repoGitDir(org, repo);

  const [requestedBranchExists, branchCount] = await Promise.all([
    branchParam ? branchExistsDb(info.repoId, branchParam) : Promise.resolve(false),
    countBranchesDb(info.repoId),
  ]);
  const branch = branchParam && requestedBranchExists ? branchParam : info.defaultBranch;
  const sha = await resolveBranchSha(gitDir, branch, info.defaultBranch);
  const treePath = pathParam ?? "";

  // A path may point at a file — try blob resolution before listing the tree.
  const fileBlob = treePath && sha ? await repoBlob(gitDir, sha, treePath) : null;
  const isFile = fileBlob !== null;
  const entries = !isFile && sha ? sortTreeEntries(await repoTree(gitDir, sha, treePath)) : [];
  const commits = sha ? await repoCommits(gitDir, sha, 10) : [];
  const recentContributors = groupRecentContributors(commits);
  const pathCommits = !isFile && sha && entries.length > 0 ? await treePathCommits(gitDir, sha, treePath) : [];
  const entryNames = new Set(entries.map((entry) => entry.path));
  const latestCommitByEntry = new Map<string, TreePathCommit>();
  for (const commit of pathCommits) {
    for (const changedPath of commit.paths) {
      const relativePath = treePath && changedPath.startsWith(`${treePath}/`)
        ? changedPath.slice(treePath.length + 1)
        : changedPath;
      const entryName = relativePath.split("/")[0];
      if (entryName && entryNames.has(entryName) && !latestCommitByEntry.has(entryName)) {
        latestCommitByEntry.set(entryName, commit);
      }
    }
  }
  const blob = fileBlob;

  // Syntax-highlight plain text files in the viewer.
  let highlighted = "";
  if (isFile && blob?.content && !blob.isBinary) {
    const lang = langFor(treePath);
    if (lang) highlighted = await highlightCode(blob.content, lang);
  }

  // README panel: find a README* entry in this directory and render it.
  const readmeEntry = entries.find((e) => /^readme(\.\w+)?$/i.test(e.path.split("/").pop() ?? ""));
  let readme: { path: string; content: string } | null = null;
  if (!isFile && readmeEntry && sha) {
    const content = await repoBlob(gitDir, sha, treePath ? `${treePath}/${readmeEntry.path}` : readmeEntry.path);
    if (content && !content.isBinary && content.content) {
      readme = { path: readmeEntry.path, content: content.content };
    }
  }

  return (
    <div className="code-layout">
      {/* left: branch + tree */}
      <section className="min-w-0">
        <div className="code-toolbar">
          <Link prefetch={false} href={"/" + org} className="code-toolbar-link" aria-label={"Open organization " + org}>{org}</Link>
          <BranchSwitcher org={org} repo={repo} branch={branch} branchCount={branchCount} path={treePath} />
          <FileFinder org={org} repo={repo} branch={branch} path={treePath} />
          {branchCount > 1 && (
            <a href={`/${org}/${repo}/branches`} className="code-toolbar-link">{branchCount} branches</a>
          )}
          <div className="flex-1" />
          <CloneControl url={cloneBase() + "/git/" + org + "/" + repo + ".git"} />
        </div>

        {treePath && <RepoBreadcrumb org={org} repo={repo} branch={branch} path={treePath} />}

        {isFile && blob ? (
          <FileView org={org} repo={repo} branch={branch} sha={sha} path={treePath} blob={blob} highlighted={highlighted} />
        ) : (
          <section className="file-browser card" aria-label={`Repository files on ${branch}`}>
            {commits[0] && <LatestCommitSummary org={org} repo={repo} commit={commits[0]} />}
            {(entries.length > 0 || treePath) && (
              <div className="file-tree-heading" aria-hidden="true">
                <span>Name</span>
                <span>Latest commit</span>
                <span>Updated</span>
              </div>
            )}
            {entries.length === 0 && !treePath && (
              <div className="empty-repository">
                <div className="text-[var(--text-dim)]">
                  Empty repository. Push your first commit:
                </div>
                <pre className="mono text-[12px] p-3 rounded border bg-[var(--bg)] overflow-x-auto">{[
                  "git init",
                  `git remote add origin ${cloneBase()}/git/${org}/${repo}.git`,
                  'echo "# ' + repo + '" > README.md',
                  "git add . && git commit -m \"first commit\"",
                  "git push -u origin main",
                ].join("\n")}</pre>
              </div>
            )}
            {(treePath || entries.length > 0) && (
              <div className="file-tree" role="list" aria-label="Repository entries">
                {treePath && <UpDir org={org} repo={repo} branch={branch} treePath={treePath} />}
                {entries.map((e) => (
                  <TreeRow
                    key={e.path}
                    org={org}
                    repo={repo}
                    branch={branch}
                    entry={e}
                    treePath={treePath}
                    lastCommit={latestCommitByEntry.get(e.path) ?? null}
                  />
                ))}
              </div>
            )}
            {treePath && entries.length === 0 && (
              <div className="file-tree-unavailable" role="status">
                <strong>No files found at this path on {branch}.</strong>
                <a href={`/${org}/${repo}?ref=${encodeURIComponent(branch)}`}>Browse the repository root</a>
              </div>
            )}
          </section>
        )}

        {readme && (
          <div className="card mt-5 overflow-hidden">
            <div className="px-4 py-2 border-b text-[13px] mono text-[var(--text-dim)]">{readme.path}</div>
            <div className="p-4 text-[13px] leading-relaxed">
              <Markdown text={readme.content} />
            </div>
          </div>
        )}

      </section>
      <aside className="code-sidebar">
        <section className="sidebar-panel">
          <h2>About</h2>
          <div className="sidebar-panel-body">
            <p>{info.description || "No repository description has been added yet."}</p>
            <div className="sidebar-detail"><span>Visibility</span><strong className="inline-flex items-center gap-1.5">{info.visibility === "public" ? <Globe2 size={13} aria-hidden="true" /> : <LockKeyhole size={13} aria-hidden="true" />}{info.visibility}</strong></div>
            <div className="sidebar-detail"><span>Default branch</span><strong className="inline-flex items-center gap-1.5 mono text-[11px]"><GitBranch size={13} aria-hidden="true" />{info.defaultBranch}</strong></div>
            <div className="sidebar-detail"><span>Branches</span><strong>{branchCount}</strong></div>
            <div className="sidebar-detail"><span>Latest commit</span><strong className="mono text-[11px]">{sha?.slice(0, 7) ?? "—"}</strong></div>
          </div>
        </section>
        <section className="sidebar-panel" aria-labelledby="recent-contributors-heading">
          <h2 id="recent-contributors-heading">Recent contributors</h2>
          <div className="sidebar-panel-body">
            {commits.length > 0 && <p className="repo-contributor-note">From this branch’s latest {commits.length} {commits.length === 1 ? "commit" : "commits"}</p>}
            {recentContributors.length > 0 ? (
              <ul className="repo-contributors">
                {recentContributors.map((contributor) => (
                  <li className="repo-contributor" key={contributor.key}>
                    <span className="commit-avatar" aria-hidden="true">{initials(contributor.name)}</span>
                    <span className="repo-contributor-copy">
                      <strong className="repo-contributor-name">{contributor.name}</strong>
                      <span className="repo-contributor-count">{contributor.count} {contributor.count === 1 ? "commit" : "commits"}</span>
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="repo-contributor-empty">No commits on this branch yet.</p>
            )}
          </div>
        </section>
      </aside>
    </div>
  );
}

function LatestCommitSummary({ org, repo, commit }: {
  org: string; repo: string; commit: { sha: string; message: string; authorName: string; committedAt: string };
}) {
  const firstLine = commit.message.split("\n")[0] || "(no commit message)";
  return (
    <div className="latest-commit-summary">
      <div className="commit-avatar" aria-hidden="true">{initials(commit.authorName)}</div>
      <div className="latest-commit-copy">
        <div className="latest-commit-title-row">
          <a href={`/${org}/${repo}/commits/${commit.sha}`} className="latest-commit-message" title={commit.message}>
            {firstLine}
          </a>
          <span className="latest-commit-author">by <strong>{commit.authorName}</strong></span>
        </div>
        <time className="latest-commit-date" dateTime={commit.committedAt} title={commit.committedAt}>
          committed on {formatCommitDate(commit.committedAt)}
        </time>
      </div>
      <a href={`/${org}/${repo}/commits/${commit.sha}`} className="latest-commit-sha mono" title={`Commit ${commit.sha}`}>
        {commit.sha.slice(0, 7)}
      </a>
      <a href={`/${org}/${repo}/commits`} className="history-link">
        <History size={14} aria-hidden="true" />
        History
      </a>
    </div>
  );
}

function initials(name: string): string {
  return name.trim().split(/\s+/).slice(0, 2).map((part) => part[0]?.toUpperCase() ?? "").join("") || "?";
}

function groupRecentContributors(commits: Awaited<ReturnType<typeof repoCommits>>) {
  const contributors = new Map<string, { key: string; name: string; count: number }>();
  for (const commit of commits) {
    const name = commit.authorName.trim() || "Unknown author";
    const key = commit.authorEmail.trim().toLocaleLowerCase() || name.toLocaleLowerCase();
    const existing = contributors.get(key);
    if (existing) existing.count += 1;
    else contributors.set(key, { key, name, count: 1 });
  }
  return [...contributors.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

function formatCommitDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "an unknown date";
  return new Intl.DateTimeFormat("en", { month: "short", day: "numeric", year: "numeric" }).format(date);
}

function CloneControl({ url }: { url: string }) {
  return (
    <details className="code-menu">
      <summary className="btn btn-primary code-menu-trigger"><Code2 size={15} aria-hidden="true" />Code<ChevronDown size={14} aria-hidden="true" /></summary>
      <div className="code-menu-popover">
        <h2>Clone this repository</h2>
        <label className="clone-url-label" htmlFor="https-clone-url">HTTPS</label>
        <div className="clone-url-row">
          <input id="https-clone-url" className="clone-url-input" aria-label="HTTPS clone URL" readOnly value={url} />
          <CopyButton value={url} label="Copy URL" />
        </div>
        <p>Use this URL in your Git client to clone the repository.</p>
      </div>
    </details>
  );
}

function RepoBreadcrumb({ org, repo, branch, path }: {
  org: string; repo: string; branch: string; path: string;
}) {
  const segments = path.split("/").filter(Boolean);
  let currentPath = "";
  return (
    <nav className="file-breadcrumb" aria-label="File path">
      <Link href={`/${org}/${repo}?ref=${encodeURIComponent(branch)}`}>Code</Link>
      {segments.map((segment, index) => {
        currentPath = currentPath ? `${currentPath}/${segment}` : segment;
        const isCurrent = index === segments.length - 1;
        const href = `/${org}/${repo}?ref=${encodeURIComponent(branch)}&path=${encodeURIComponent(currentPath)}`;
        return (
          <span className="file-breadcrumb-segment" key={currentPath}>
            <ChevronRight size={13} aria-hidden="true" />
            {isCurrent
              ? <span aria-current="page">{segment}</span>
              : <Link href={href}>{segment}</Link>}
          </span>
        );
      })}
    </nav>
  );
}

function UpDir({ org, repo, branch, treePath }: { org: string; repo: string; branch: string; treePath: string }) {
  const parent = treePath.split("/").slice(0, -1).join("/");
  const href = `/${org}/${repo}?ref=${encodeURIComponent(branch)}${parent ? `&path=${encodeURIComponent(parent)}` : ""}`;
  return (
    <div className="file-tree-row" role="listitem">
      <div className="file-tree-name">
        <ChevronUp size={15} aria-hidden="true" className="tree-icon" />
        <Link href={href} className="mono" aria-label="Parent directory">..</Link>
      </div>
      <span className="file-tree-commit">Parent directory</span>
      <span className="file-tree-date">—</span>
    </div>
  );
}

function TreeRow({ org, repo, branch, entry, treePath, lastCommit }: {
  org: string; repo: string; branch: string; entry: { path: string; type: string }; treePath: string; lastCommit: TreePathCommit | null;
}) {
  const name = entry.path;
  const isTree = entry.type === "tree";
  const childPath = treePath ? `${treePath}/${name}` : name;
  const href = `/${org}/${repo}?ref=${encodeURIComponent(branch)}&path=${encodeURIComponent(childPath)}`;
  return (
    <div className="file-tree-row" role="listitem">
      <div className="file-tree-name">
        <TreeEntryIcon path={name} isDirectory={isTree} />
        <Link href={href} prefetch={false} aria-label={`${isTree ? "Folder" : "File"} ${name}`}>{name}</Link>
      </div>
      {lastCommit ? (
        <Link className="file-tree-commit" href={`/${org}/${repo}/commits/${lastCommit.sha}`} title={`${lastCommit.message} by ${lastCommit.authorName}`}>
          {lastCommit.message || "(no commit message)"}
        </Link>
      ) : <span className="file-tree-commit">—</span>}
      {lastCommit ? (
        <time className="file-tree-date" dateTime={lastCommit.committedAt} title={lastCommit.committedAt}>
          {formatRelativeCommitDate(lastCommit.committedAt)}
        </time>
      ) : <span className="file-tree-date">—</span>}
    </div>
  );
}

function formatRelativeCommitDate(iso: string): string {
  const committed = new Date(iso);
  if (Number.isNaN(committed.getTime())) return "unknown";
  const minutes = Math.max(0, Math.floor((Date.now() - committed.getTime()) / 60_000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  return new Intl.DateTimeFormat("en", { month: "short", day: "numeric", year: "numeric" }).format(committed);
}

function TreeEntryIcon({ path, isDirectory }: { path: string; isDirectory: boolean }) {
  const iconClass = "tree-icon" + (isDirectory ? " is-folder" : "");
  if (isDirectory) return <Folder size={16} aria-hidden="true" className={iconClass} />;
  const kind = fileTreeIconKind(path);
  if (kind === "code") {
    return <FileCode2 size={16} aria-hidden="true" className={iconClass + " is-code"} />;
  }
  if (kind === "config") {
    return <FileJson2 size={16} aria-hidden="true" className={iconClass + " is-config"} />;
  }
  if (kind === "text") {
    return <FileText size={16} aria-hidden="true" className={iconClass} />;
  }
  if (kind === "image") {
    return <FileImage size={16} aria-hidden="true" className={iconClass + " is-image"} />;
  }
  if (kind === "video") return <FileVideo size={16} aria-hidden="true" className={iconClass} />;
  if (kind === "audio") return <FileAudio size={16} aria-hidden="true" className={iconClass} />;
  if (kind === "archive") return <FileArchive size={16} aria-hidden="true" className={iconClass} />;
  return <File size={16} aria-hidden="true" className={iconClass} />;
}

function FileView({ org, repo, branch, sha, path, blob, highlighted }: {
  org: string; repo: string; branch: string; sha: string | null;
  path: string; blob: { content: string | null; isBinary: boolean };
  highlighted?: string;
}) {
  const rawUrl = `/raw/${org}/${repo}/${path}?ref=${encodeURIComponent(branch)}`;
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  const isImage = ["png", "jpg", "jpeg", "gif", "svg", "webp", "ico"].includes(ext);
  const isMarkdown = ext === "md" || ext === "markdown";
  const lines = blob.content ? blob.content.split("\n") : [];
  return (
    <div className="card overflow-hidden">
      <div className="px-4 py-2 border-b flex items-center gap-3 flex-wrap">
        <span className="min-w-0 flex-1 break-all text-[13px] mono text-[var(--text-dim)]">{path}</span>
        {!blob.isBinary && blob.content !== null && (
          <a className="btn px-2 py-0.5 text-xs" href={rawUrl} title="Open the file as plain text">Raw</a>
        )}
        <CopyButton value={path} label="Copy path" />
        <a className="btn px-2 py-0.5 text-xs" href={`${rawUrl}&download=1`}>Download</a>
        {sha && (
          <Link className="btn px-2 py-0.5 text-xs" title="View line-by-line blame on this branch"
            href={`/${org}/${repo}/blame/${path}?ref=${encodeURIComponent(branch)}`}>Blame</Link>
        )}
      </div>
      {isImage ? (
        <div className="p-6 flex justify-center bg-[var(--bg)]">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={rawUrl} alt={path} className="max-h-[70vh] rounded border" />
        </div>
      ) : blob.isBinary ? (
        <div className="px-4 py-8 text-center text-[var(--text-dim)] text-[13px]">
          Binary file — <a className="text-[var(--accent)]" href={`${rawUrl}&download=1`}>download</a>
        </div>
      ) : blob.content === null ? (
        <div className="px-4 py-8 text-center text-[var(--text-dim)] text-[13px]">File too large to display</div>
      ) : isMarkdown ? (
        <div className="p-4 text-[13px] leading-relaxed">
          <Markdown text={blob.content} lineAnchors />
        </div>
      ) : highlighted ? (
        <div className="file-code-highlighted overflow-x-auto" style={{ maxHeight: "70vh" }}
          dangerouslySetInnerHTML={{ __html: highlighted }} />
      ) : (
        <pre className="overflow-x-auto p-4 text-[12.5px] mono leading-relaxed" style={{ maxHeight: "70vh" }}>
          {lines.map((content, i) => (
            <span key={i} id={`L${i + 1}`} className="block hover:bg-[var(--bg-hover)] group">
              <span className="inline-block w-10 pr-2 mr-3 text-right text-[var(--text-faint)] select-none border-r group-hover:text-[var(--accent)]">
                {i + 1}
              </span>
              {content || " "}
            </span>
          ))}
        </pre>
      )}
    </div>
  );
}

function cloneBase(): string {
  return (process.env.FORGE_EXTERNAL_URL ?? "http://localhost:3000").replace(/\/$/, "");
}
