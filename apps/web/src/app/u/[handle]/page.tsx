// /u/[handle] — public profile: repos they own (orgs they own), recent
// activity across those orgs, joined date. Private repos stay hidden
// unless the viewer can read them.

import { eq } from "drizzle-orm";
import { db, users } from "@forge/db";
import { currentUser } from "@/server/session";
import { listProfileActivity, listProfileReposPage } from "@/server/api";
import { encodeRepoCursor, parseRepoCursor } from "@/server/repo-cursor";
import Link from "next/link";

export const dynamic = "force-dynamic";

const PAGE_SIZE = 30;

function pageHref(handle: string, cursor: Parameters<typeof encodeRepoCursor>[0], direction: "older" | "newer"): string {
  const params = new URLSearchParams({ direction, cursor: encodeRepoCursor(cursor) });
  return `/u/${encodeURIComponent(handle)}?${params.toString()}`;
}

export default async function ProfilePage({ params, searchParams }: {
  params: Promise<{ handle: string }>;
  searchParams: Promise<{ cursor?: string; direction?: string }>;
}) {
  const { handle } = await params;
  const userRow = (await db
    .select({ id: users.id, name: users.name, handle: users.handle, createdAt: users.createdAt })
    .from(users)
    .where(eq(users.handle, handle))
    .limit(1))[0];
  if (!userRow) {
    return <div className="p-8 text-center text-[var(--text-dim)]">No such user: {handle}</div>;
  }

  const viewer = await currentUser();
  const pageParams = await searchParams;
  const cursor = parseRepoCursor(pageParams.cursor);
  const direction = cursor && pageParams.direction === "newer" ? "newer" : "older";
  const [repoPage, actVisible] = await Promise.all([
    listProfileReposPage(userRow.id, userRow.handle, viewer?.id ?? null, { cursor, direction, limit: PAGE_SIZE }),
    listProfileActivity(userRow.id, userRow.handle, viewer?.id ?? null),
  ]);
  const visibleRepos = repoPage.repos;

  return (
    <div className="max-w-3xl">
      <div className="flex items-center gap-4 mb-6">
        <div className="w-16 h-16 rounded-full bg-[var(--accent)]/15 border flex items-center justify-center text-2xl">
          {userRow.name.slice(0, 1).toUpperCase()}
        </div>
        <div>
          <h1 className="text-lg font-semibold">{userRow.name}</h1>
          <div className="text-[13px] text-[var(--text-dim)] mono">@{userRow.handle}</div>
          <div className="text-xs text-[var(--text-faint)]">joined {new Date(userRow.createdAt).toLocaleDateString()}</div>
        </div>
      </div>

      <h2 className="text-base font-semibold mb-2">Repositories</h2>
      {visibleRepos.length === 0 && cursor ? (
        <div className="card p-6 text-center text-[var(--text-dim)] text-[13px] mb-6">
          <p>No repositories on this page.</p>
          <Link className="workspace-text-link" href={`/u/${encodeURIComponent(userRow.handle)}`}>Return to the newest repositories</Link>
        </div>
      ) : visibleRepos.length === 0 ? (
        <div className="card p-6 text-center text-[var(--text-dim)] text-[13px] mb-6">No visible repositories.</div>
      ) : (
        <div className="card divide-y mb-6">
          {visibleRepos.map((r) => (
            <Link key={r.id} href={`/${r.orgSlug}/${r.name}`} className="block px-4 py-3 hover:bg-[var(--bg-hover)]">
              <div className="flex items-baseline gap-2">
                <span className="font-medium">{r.orgSlug}/<span className="text-[var(--accent)]">{r.name}</span></span>
                <span className="text-[10px] uppercase border border-[var(--border-strong)] rounded-full px-1.5 py-px text-[var(--text-faint)]">{r.visibility}</span>
                <span className="flex-1" />
                <span className="text-xs text-[var(--text-faint)]">
                  {r.updatedAt ? new Date(r.updatedAt).toLocaleDateString() : "Updated date unavailable"}
                </span>
              </div>
              {r.description && <div className="text-[13px] text-[var(--text-dim)] mt-0.5">{r.description}</div>}
            </Link>
          ))}
        </div>
      )}
      {visibleRepos.length > 0 && (repoPage.hasNewer || repoPage.hasOlder) && (
        <nav aria-label="Profile repository pages" className="workspace-pagination">
          {repoPage.hasNewer && repoPage.newerCursor
            ? <Link href={pageHref(userRow.handle, repoPage.newerCursor, "newer")}>← Newer repositories</Link>
            : <span />}
          {repoPage.hasOlder && repoPage.olderCursor
            ? <Link href={pageHref(userRow.handle, repoPage.olderCursor, "older")}>Older repositories →</Link>
            : <span />}
        </nav>
      )}

      <h2 className="text-base font-semibold mb-2">Activity</h2>
      {actVisible.length === 0 ? (
        <div className="card p-6 text-center text-[var(--text-dim)] text-[13px]">No recent activity.</div>
      ) : (
        <div className="card divide-y">
          {actVisible.map((a) => (
            <div key={a.id} className="px-4 py-2.5 text-[13px]">
              <span className="text-[var(--text-faint)] mono text-xs">{a.type}</span>
              <span className="mx-2">{typeof (a.data as { title?: string }).title === "string" ? (a.data as { title?: string }).title : ""}</span>
              <span className="text-xs text-[var(--text-faint)]">· {a.repoId !== null ? `${a.orgSlug}/${a.repoName}` : ""}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
