// /org — organization landing: its repositories and members.

import { and, count, eq } from "drizzle-orm";
import { Suspense } from "react";
import { db, organizations, repositories } from "@forge/db";
import Link from "next/link";
import { notFound } from "next/navigation";
import {
  ArrowRight, Building2, FolderGit2, GitBranch, GitPullRequest, Globe2,
  LockKeyhole, Plus, Search,
} from "lucide-react";
import { OrgMembers } from "@/components/OrgMembers";
import { WorkspaceLoading } from "@/components/WorkspaceLoading";
import { currentUser } from "@/server/session";
import { roleCanWrite, roleInOrg } from "@/server/authz";
import { listOrgReposPage } from "@/server/api";
import { encodeRepoCursor, parseRepoCursor } from "@/server/repo-cursor";

export const dynamic = "force-dynamic";

const PAGE_SIZE = 30;

function pageHref(orgSlug: string, cursor: Parameters<typeof encodeRepoCursor>[0], direction: "older" | "newer", query: string): string {
  const params = new URLSearchParams({ direction, cursor: encodeRepoCursor(cursor) });
  if (query) params.set("q", query);
  return `/${orgSlug}?${params.toString()}`;
}

export default async function OrgPage({ params, searchParams }: {
  params: Promise<{ org: string }>;
  searchParams: Promise<{ cursor?: string; direction?: string; q?: string }>;
}) {
  const { org: orgSlug } = await params;
  const orgRows = await db.select().from(organizations).where(eq(organizations.slug, orgSlug)).limit(1);
  const org = orgRows[0];
  if (!org) notFound();

  const pageParams = await searchParams;
  const boundaryKey = JSON.stringify([pageParams.cursor ?? "", pageParams.direction ?? "", pageParams.q ?? ""]);
  return (
    <Suspense key={boundaryKey} fallback={<WorkspaceLoading />}>
      <OrgWorkspace org={org} pageParams={pageParams} />
    </Suspense>
  );
}

async function OrgWorkspace({ org, pageParams }: {
  org: typeof organizations.$inferSelect;
  pageParams: { cursor?: string; direction?: string; q?: string };
}) {
  const orgSlug = org.slug;
  const user = await currentUser();
  const you = user ? await roleInOrg(org.id, user.id) : "none";
  const query = (pageParams.q ?? "").trim().slice(0, 100);

  // Private repos are only listed for org members/owner (authz parity).
  const cursor = parseRepoCursor(pageParams.cursor);
  const direction = cursor && pageParams.direction === "newer" ? "newer" : "older";
  const visibilityFilter = you === "none"
    ? and(eq(repositories.orgId, org.id), eq(repositories.visibility, "public"))
    : eq(repositories.orgId, org.id);
  const [repoPage, countRows] = await Promise.all([
    listOrgReposPage(org.id, you !== "none", { cursor, direction, limit: PAGE_SIZE, query }),
    db.select({ total: count() }).from(repositories).where(visibilityFilter),
  ]);
  const pageRepos = repoPage.repos;
  const totalRepos = countRows[0]?.total ?? 0;

  return (
    <div className="org-page">
      <header className="org-heading">
        <div className="org-heading-main">
          <span className="org-heading-icon"><Building2 size={21} aria-hidden="true" /></span>
          <div className="org-heading-copy">
            <h1>{org.name}</h1>
            <p><span className="mono">{org.slug}</span><span aria-hidden="true">·</span>{totalRepos} {totalRepos === 1 ? "repository" : "repositories"}</p>
          </div>
        </div>
        {roleCanWrite(you) && (
          <Link href="/new" className="btn btn-primary"><Plus size={15} aria-hidden="true" />New repository</Link>
        )}
      </header>

      <section className="org-repositories" aria-labelledby="org-repositories-heading">
        <div className="org-section-heading">
          <div>
            <h2 id="org-repositories-heading">Repositories</h2>
            <p>{query
              ? "Search results across repositories in this organization."
              : "Projects owned by this organization."}</p>
          </div>
          <span className="org-repository-total">{totalRepos} total</span>
        </div>

        <div className="org-repository-toolbar">
          <form action={`/${orgSlug}`} method="get" role="search" className="repo-list-search">
            <Search size={14} aria-hidden="true" />
            <input type="search" name="q" defaultValue={query} maxLength={100} placeholder="Search by name or description" aria-label="Search repositories" />
            <button type="submit" className="btn">Search</button>
          </form>
          {query && <Link className="org-clear-search" href={`/${orgSlug}`} aria-label="Clear repository search">Clear search</Link>}
        </div>

        {pageRepos.length === 0 && !cursor && !query && totalRepos === 0 ? (
          <div className="org-empty card">
            <span className="org-empty-icon"><FolderGit2 size={22} aria-hidden="true" /></span>
            <h3>No repositories yet</h3>
            <p>Create a repository here to keep your organization’s projects together.</p>
            {roleCanWrite(you)
              ? <Link className="btn btn-primary" href="/new"><Plus size={15} aria-hidden="true" />Create repository</Link>
              : <span className="org-empty-note">An organization member can create the first repository.</span>}
          </div>
        ) : pageRepos.length === 0 && !cursor && query ? (
          <div className="org-empty card">
            <span className="org-empty-icon"><Search size={21} aria-hidden="true" /></span>
            <h3>No repositories match this search</h3>
            <p>Try a different repository name or description.</p>
            <Link className="org-clear-search" href={`/${orgSlug}`} aria-label="Clear repository search">Clear search<ArrowRight size={14} aria-hidden="true" /></Link>
          </div>
        ) : pageRepos.length === 0 ? (
          <div className="org-empty card">
            <h3>No repositories on this page</h3>
            <Link className="org-clear-search" href={`/${orgSlug}`}>Return to the newest repositories<ArrowRight size={14} aria-hidden="true" /></Link>
          </div>
        ) : (
          <div className="org-repository-list card">
            {pageRepos.map((repo) => (
              <Link key={repo.id} href={`/${orgSlug}/${repo.name}`} className="org-repository-row">
                <span className="org-repository-icon"><FolderGit2 size={18} aria-hidden="true" /></span>
                <span className="org-repository-main">
                  <span className="org-repository-title">
                    <strong>{repo.name}</strong>
                    <span className="org-visibility-badge">
                      {repo.visibility === "public" ? <Globe2 size={11} aria-hidden="true" /> : <LockKeyhole size={11} aria-hidden="true" />}
                      {repo.visibility}
                    </span>
                  </span>
                  <span className="org-repository-description">{repo.description || "No description provided."}</span>
                  <span className="org-repository-meta">
                    <span><GitBranch size={12} aria-hidden="true" />{repo.defaultBranch}</span>
                    <span>{formatRelativeDate(repo.updatedAt)}</span>
                  </span>
                </span>
                <span className="org-repository-counts">
                  {repo.openPrCount > 0 && <span><GitPullRequest size={13} aria-hidden="true" />{repo.openPrCount} open</span>}
                </span>
                <ArrowRight className="org-repository-arrow" size={15} aria-hidden="true" />
              </Link>
            ))}
          </div>
        )}

        {pageRepos.length > 0 && (repoPage.hasNewer || repoPage.hasOlder) && (
          <nav aria-label="Repository pages" className="org-pagination">
            {repoPage.hasNewer && repoPage.newerCursor
              ? <Link href={pageHref(orgSlug, repoPage.newerCursor, "newer", query)}>← Newer repositories</Link>
              : <span />}
            {repoPage.hasOlder && repoPage.olderCursor
              ? <Link href={pageHref(orgSlug, repoPage.olderCursor, "older", query)}>Older repositories →</Link>
              : <span />}
          </nav>
        )}
      </section>

      {you !== "none" && <OrgMembers org={orgSlug} you={you} />}
    </div>
  );
}

function formatRelativeDate(value: string | null): string {
  if (!value) return "Never updated";
  const timestamp = new Date(value).getTime();
  if (Number.isNaN(timestamp)) return "Updated date unavailable";
  const minutes = Math.max(0, Math.floor((Date.now() - timestamp) / 60_000));
  if (minutes < 1) return "Updated just now";
  if (minutes < 60) return `Updated ${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `Updated ${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `Updated ${days}d ago`;
  return `Updated ${new Intl.DateTimeFormat("en", { month: "short", day: "numeric", year: "numeric" }).format(timestamp)}`;
}
