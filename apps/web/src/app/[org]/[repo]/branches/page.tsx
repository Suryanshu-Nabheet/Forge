// /[org]/[repo]/branches — branch list with compare links and delete
// (member-gated via API; the page renders for anyone who can read).

import { findVisibleRepo, canWriteRepo } from "@/server/authz";
import { currentUser } from "@/server/session";
import { db, branches } from "@forge/db";
import { eq } from "drizzle-orm";
import Link from "next/link";
import { DeleteBranchButton } from "@/components/DeleteBranchButton";
import { ArrowRight, Clock3, GitBranch, GitCompareArrows } from "lucide-react";

export const dynamic = "force-dynamic";

export default async function BranchesPage({ params }: { params: Promise<{ org: string; repo: string }> }) {
  const { org, repo } = await params;
  const info = await findVisibleRepo(org, repo);
  if (!info) return <div className="text-[var(--text-dim)]">not found</div>;
  const user = await currentUser();
  const canWrite = user ? await canWriteRepo(info.orgId, user.id) : false;

  const rows = await db
    .select({ name: branches.name, commitSha: branches.commitSha, isDefault: branches.isDefault, updatedAt: branches.updatedAt })
    .from(branches)
    .where(eq(branches.repoId, info.repoId))
    .orderBy(branches.name);

  return (
    <div className="branch-page">
      <header className="page-heading branch-heading">
        <div>
          <h1>Branches</h1>
          <p>{rows.length} {rows.length === 1 ? "branch" : "branches"} in this repository</p>
        </div>
        <Link href={`/${org}/${repo}`} className="btn"><GitBranch size={14} aria-hidden="true" />Browse code</Link>
      </header>

      {rows.length === 0 ? (
        <div className="branch-empty card">
          <span className="branch-empty-icon"><GitBranch size={22} aria-hidden="true" /></span>
          <h2>No branches yet</h2>
          <p>Push your first commit to create the default branch, or push another branch to start a comparison.</p>
        </div>
      ) : (
        <div className="branch-list card" role="list" aria-label="Repository branches">
          <div className="branch-list-heading" aria-hidden="true"><span>Branch</span><span>Last commit</span><span>Updated</span><span /></div>
          {rows.map((branch) => (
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
