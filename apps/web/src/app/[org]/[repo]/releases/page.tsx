// /[org]/[repo]/releases — tag-based releases with Markdown notes.

import { findVisibleRepo } from "@/server/authz";
import { db, releases } from "@forge/db";
import { desc, eq } from "drizzle-orm";
import Link from "next/link";
import { ReleaseActions } from "@/components/ReleaseActions";
import { currentUser } from "@/server/session";
import { canWriteRepo } from "@/server/authz";

export const dynamic = "force-dynamic";

export default async function ReleasesPage({ params }: { params: Promise<{ org: string; repo: string }> }) {
  const { org, repo } = await params;
  const info = await findVisibleRepo(org, repo);
  if (!info) return <div className="text-[var(--text-dim)]">not found</div>;
  const user = await currentUser();
  const canManageReleases = Boolean(user && await canWriteRepo(info.orgId, user.id));

  const rows = await db
    .select()
    .from(releases)
    .where(eq(releases.repoId, info.repoId))
    .orderBy(desc(releases.id))
    .limit(30);

  return (
    <div>
      <div className="flex items-center justify-between mb-4">
        <h1 className="text-lg font-semibold">Releases</h1>
        <Link href={`/${org}/${repo}/releases/new`} className="btn btn-primary text-xs">New release</Link>
      </div>

      {rows.length === 0 ? (
        <div className="card p-8 text-center text-[var(--text-dim)] text-[13px]">
          No releases yet — tag a commit to publish one.
        </div>
      ) : (
        <div className="space-y-4">
          {rows.map((r) => <ReleaseActions key={r.id} org={org} repo={repo} tagName={r.tagName}
            name={r.name} notes={r.notes} prerelease={r.isPrerelease} targetSha={r.targetSha}
            createdAt={r.createdAt.toISOString()} canManage={canManageReleases} />)}
        </div>
      )}
    </div>
  );
}
