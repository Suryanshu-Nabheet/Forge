// /org — organization landing: its repositories.

import { and, count, eq } from "drizzle-orm";
import { db, organizations, repositories } from "@forge/db";
import Link from "next/link";
import { OrgMembers } from "@/components/OrgMembers";
import { currentUser } from "@/server/session";
import { roleInOrg } from "@/server/authz";
import { listOrgReposPage } from "@/server/api";
import { encodeRepoCursor, parseRepoCursor } from "@/server/repo-cursor";

export const dynamic = "force-dynamic";

const PAGE_SIZE = 30;

function pageHref(orgSlug: string, cursor: Parameters<typeof encodeRepoCursor>[0], direction: "older" | "newer"): string {
  return `/${orgSlug}?direction=${direction}&cursor=${encodeRepoCursor(cursor)}`;
}

export default async function OrgPage({ params, searchParams }: {
  params: Promise<{ org: string }>;
  searchParams: Promise<{ cursor?: string; direction?: string }>;
}) {
  const { org: orgSlug } = await params;
  const pageParams = await searchParams;
  const orgRows = await db.select().from(organizations).where(eq(organizations.slug, orgSlug)).limit(1);
  const org = orgRows[0];
  if (!org) {
    return <div className="p-8 text-center text-[var(--text-dim)]">Organization not found: {orgSlug}</div>;
  }

  const user = await currentUser();
  const you = user ? await roleInOrg(org.id, user.id) : "none";

  // Private repos are only listed for org members/owner (authz parity).
  const cursor = parseRepoCursor(pageParams.cursor);
  const direction = cursor && pageParams.direction === "newer" ? "newer" : "older";
  const visibilityFilter = you === "none"
    ? and(eq(repositories.orgId, org.id), eq(repositories.visibility, "public"))
    : eq(repositories.orgId, org.id);
  const [repoPage, countRows] = await Promise.all([
    listOrgReposPage(org.id, you !== "none", { cursor, direction, limit: PAGE_SIZE }),
    db.select({ total: count() }).from(repositories).where(visibilityFilter),
  ]);
  const repos = repoPage.repos;
  const totalRepos = countRows[0]?.total ?? 0;

  return (
    <div>
      <div className="mb-5">
        <h1 className="text-lg font-semibold">{org.name}</h1>
        <p className="text-[13px] text-[var(--text-dim)]">
          <span className="mono">{org.slug}</span> · {totalRepos} repositor{totalRepos === 1 ? "y" : "ies"}
        </p>
      </div>
      {repos.length === 0 && !cursor && totalRepos === 0 ? (
        <div className="card p-8 text-center text-[var(--text-dim)] text-[13px]">
          No repositories in this org yet. <Link className="text-[var(--accent)]" href="/new">Create one</Link>.
        </div>
      ) : repos.length === 0 ? (
        <div className="card p-6 text-center text-[13px] text-[var(--text-dim)]">
          No repositories on this page. <Link className="text-[var(--accent)] hover:underline" href={`/${orgSlug}`}>Return to the newest repositories.</Link>
        </div>
      ) : (
        <div className="card divide-y">
          {repos.map((r) => (
            <Link key={r.id} href={`/${orgSlug}/${r.name}`} className="block px-4 py-3 hover:bg-[var(--bg-hover)]">
              <div className="flex items-baseline gap-2">
                <span className="font-medium">{r.name}</span>
                <span className="text-[10px] uppercase tracking-wide border border-[var(--border-strong)] rounded-full px-1.5 py-px text-[var(--text-faint)]">
                  {r.visibility}
                </span>
                <span className="flex-1" />
                {Number(r.openPrCount) > 0 && (
                  <span className="text-xs text-[var(--purple)]">● {Number(r.openPrCount)} PR{Number(r.openPrCount) === 1 ? "" : "s"}</span>
                )}
              </div>
              {r.description && <p className="text-[13px] text-[var(--text-dim)] mt-0.5">{r.description}</p>}
            </Link>
          ))}
        </div>
      )}
      {repos.length > 0 && (repoPage.hasNewer || repoPage.hasOlder) && (
        <nav aria-label="Repository pages" className="mt-4 flex justify-between text-[13px]">
          {repoPage.hasNewer && repoPage.newerCursor ? (
            <Link className="text-[var(--accent)] hover:underline" href={pageHref(orgSlug, repoPage.newerCursor, "newer")}>← Newer repositories</Link>
          ) : <span />}
          {repoPage.hasOlder && repoPage.olderCursor ? (
            <Link className="text-[var(--accent)] hover:underline" href={pageHref(orgSlug, repoPage.olderCursor, "older")}>Older repositories →</Link>
          ) : <span />}
        </nav>
      )}
      {you !== "none" && <OrgMembers org={orgSlug} you={you} />}
    </div>
  );
}
