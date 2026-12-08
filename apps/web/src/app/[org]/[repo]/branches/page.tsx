// /[org]/[repo]/branches — bounded branch listing with compare links and delete
// (member-gated via API; the page renders for anyone who can read).

import { findVisibleRepo, canWriteRepo } from "@/server/authz";
import { currentUser } from "@/server/session";
import { InvalidBranchCursorError, listBranchesPage, BRANCH_PAGE_SIZE } from "@/server/branch-pagination";
import Link from "next/link";
import { notFound } from "next/navigation";
import { DeleteBranchButton } from "@/components/DeleteBranchButton";
import { ArrowRight, Clock3, GitBranch, GitCompareArrows } from "lucide-react";

export const dynamic = "force-dynamic";

interface PageProps {
  params: Promise<{ org: string; repo: string }>;
  searchParams: Promise<{ cursor?: string }>;
}

export default async function BranchesPage({ params, searchParams }: PageProps) {
  const { org, repo } = await params;
  const { cursor } = await searchParams;
  const info = await findVisibleRepo(org, repo);
  if (!info) notFound();

  let page;
  try {
    page = await listBranchesPage(info.repoId, cursor, BRANCH_PAGE_SIZE);
  } catch (error) {
    if (error instanceof InvalidBranchCursorError) notFound();
    throw error;
  }

  const user = await currentUser();
  const canWrite = user ? await canWriteRepo(info.orgId, user.id) : false;

  return (
    <div className="branch-page">
      <header className="page-heading branch-heading">
        <div>
          <h1>Branches</h1>
          <p>{page.branches.length} {page.branches.length === 1 ? "branch" : "branches"} shown on this page</p>
        </div>
        <Link href={`/${org}/${repo}`} className="btn"><GitBranch size={14} aria-hidden="true" />Browse code</Link>
      </header>

      {page.branches.length === 0 && !cursor ? (
        <div className="branch-empty card">
          <span className="branch-empty-icon"><GitBranch size={22} aria-hidden="true" /></span>
          <h2>No branches yet</h2>
          <p>Push your first commit to create the default branch, or push another branch to start a comparison.</p>
        </div>
      ) : page.branches.length === 0 ? (
        <div className="branch-empty card">
          <span className="branch-empty-icon"><GitBranch size={22} aria-hidden="true" /></span>
          <h2>No branches on this page</h2>
          <p><Link href={`/${org}/${repo}/branches`} className="text-[var(--accent)]">Start from the first page</Link></p>
        </div>
      ) : (
        <div className="branch-list card" role="list" aria-label="Repository branches">
          <div className="branch-list-heading" aria-hidden="true"><span>Branch</span><span>Last commit</span><span>Updated</span><span /></div>
          {page.branches.map((branch) => (
            <div key={branch.name} className="branch-list-row" data-branch-name={branch.name} role="listitem">
              <div className="branch-list-name">
                <span className={`branch-list-icon ${branch.isDefault ? "is-default" : ""}`}><GitBranch size={16} aria-hidden="true" /></span>
                <Link href={`/${org}/${repo}?ref=${encodeURIComponent(branch.name)}`} className="branch-name-link">{branch.name}</Link>
                {branch.isDefault && <span className="branch-default-badge">Default</span>}
              </div>
              <Link href={`/${org}/${repo}/commits/${branch.commitSha}`} className="branch-list-sha" title={`View commit ${branch.commitSha}`}>
                {branch.commitSha.slice(0, 7)}<ArrowRight size={12} aria-hidden="true" />
              </Link>
              <span className="branch-list-updated"><Clock3 size={12} aria-hidden="true" /><time dateTime={branch.updatedAt.toISOString()} title={branch.updatedAt.toLocaleString()}>{timeAgo(branch.updatedAt)}</time></span>
              <div className="branch-list-actions">
                {!branch.isDefault && (
                  <>
                    <Link href={`/${org}/${repo}/compare?range=${encodeURIComponent(`${info.defaultBranch}...${branch.name}`)}`} className="btn branch-compare">
                      <GitCompareArrows size={13} aria-hidden="true" /><span>Compare</span>
                    </Link>
                    {canWrite && <DeleteBranchButton org={org} repo={repo} branch={branch.name} commitSha={branch.commitSha} />}
                  </>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      {(page.previousCursor || page.nextCursor) && (
        <nav className="branch-pagination" aria-label="Branch pages">
          {page.previousCursor && (
            <Link href={`/${org}/${repo}/branches?cursor=${encodeURIComponent(page.previousCursor)}`} className="btn">
              Previous page
            </Link>
          )}
          {page.nextCursor && (
            <Link href={`/${org}/${repo}/branches?cursor=${encodeURIComponent(page.nextCursor)}`} className="btn">
              Next page
            </Link>
          )}
        </nav>
      )}
    </div>
  );
}

function timeAgo(date: Date): string {
  const seconds = Math.max(1, Math.floor((Date.now() - date.getTime()) / 1000));
  if (seconds < 60) return "just now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  if (seconds < 604800) return `${Math.floor(seconds / 86400)}d ago`;
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}
