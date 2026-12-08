// /u/[handle] — public profile: repos they own (orgs they own), recent
// activity across those orgs, joined date. Private repos stay hidden
// unless the viewer can read them.

import { eq } from "drizzle-orm";
import { db, users } from "@forge/db";
import { currentUser } from "@/server/session";
import { listProfileActivityPage, listProfileReposPage } from "@/server/api";
import { encodeRepoCursor, parseRepoCursor } from "@/server/repo-cursor";
import Link from "next/link";
import { Suspense } from "react";
import { WorkspaceLoading } from "@/components/WorkspaceLoading";

export const dynamic = "force-dynamic";

const PAGE_SIZE = 30;
const ACTIVITY_PAGE_SIZE = 20;

function pageHref(handle: string, state: {
  repoCursor?: Parameters<typeof encodeRepoCursor>[0];
  repoDirection?: "older" | "newer";
  activityBefore?: number;
  activityAfter?: number;
}): string {
  const params = new URLSearchParams();
  if (state.repoCursor) {
    params.set("direction", state.repoDirection ?? "older");
    params.set("cursor", encodeRepoCursor(state.repoCursor));
  }
  if (state.activityBefore !== undefined) params.set("activityBefore", String(state.activityBefore));
  if (state.activityAfter !== undefined) params.set("activityAfter", String(state.activityAfter));
  const query = params.toString();
  return `/u/${encodeURIComponent(handle)}${query ? `?${query}` : ""}`;
}

export default async function ProfilePage({ params, searchParams }: {
  params: Promise<{ handle: string }>;
  searchParams: Promise<{ cursor?: string; direction?: string; activityBefore?: string; activityAfter?: string }>;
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

  const pageParams = await searchParams;
  const boundaryKey = JSON.stringify([
    pageParams.cursor ?? "",
    pageParams.direction ?? "",
    pageParams.activityBefore ?? "",
    pageParams.activityAfter ?? "",
  ]);
  return (
    <Suspense key={boundaryKey} fallback={<WorkspaceLoading />}>
      <ProfileWorkspace userRow={userRow} pageParams={pageParams} />
    </Suspense>
  );
}

async function ProfileWorkspace({ userRow, pageParams }: {
  userRow: Pick<typeof users.$inferSelect, "id" | "name" | "handle" | "createdAt">;
  pageParams: { cursor?: string; direction?: string; activityBefore?: string; activityAfter?: string };
}) {
  const viewer = await currentUser();
  const cursor = parseRepoCursor(pageParams.cursor);
  const direction = cursor && pageParams.direction === "newer" ? "newer" : "older";
  const activityBefore = parseActivityCursor(pageParams.activityBefore);
  const activityAfter = parseActivityCursor(pageParams.activityAfter);
  const [repoPage, activityPage] = await Promise.all([
    listProfileReposPage(userRow.id, userRow.handle, viewer?.id ?? null, { cursor, direction, limit: PAGE_SIZE }),
    listProfileActivityPage(userRow.id, userRow.handle, viewer?.id ?? null, {
      before: activityBefore,
      after: activityAfter,
      limit: ACTIVITY_PAGE_SIZE,
    }),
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
            ? <Link href={pageHref(userRow.handle, {
                repoCursor: repoPage.newerCursor,
                repoDirection: "newer",
                activityBefore,
                activityAfter,
              })}>← Newer repositories</Link>
            : <span />}
          {repoPage.hasOlder && repoPage.olderCursor
            ? <Link href={pageHref(userRow.handle, {
                repoCursor: repoPage.olderCursor,
                repoDirection: "older",
                activityBefore,
                activityAfter,
              })}>Older repositories →</Link>
            : <span />}
        </nav>
      )}

      <h2 className="text-base font-semibold mb-2">Activity</h2>
      {activityPage.items.length === 0 && (activityBefore !== undefined || activityAfter !== undefined) ? (
        <div className="card p-6 text-center text-[var(--text-dim)] text-[13px]">
          <p>No activity on this page.</p>
          <Link className="workspace-text-link" href={pageHref(userRow.handle, {
            repoCursor: cursor,
            repoDirection: cursor ? direction : undefined,
          })}>Return to recent activity</Link>
        </div>
      ) : activityPage.items.length === 0 ? (
        <div className="card p-6 text-center text-[var(--text-dim)] text-[13px]">No recent activity.</div>
      ) : (
        <div className="card divide-y">
          {activityPage.items.map((a) => (
            <div key={a.id} className="profile-activity-row px-4 py-2.5 text-[13px]">
              <span className="text-[var(--text-faint)] mono text-xs">{a.type}</span>
              <span className="mx-2">{typeof (a.data as { title?: string }).title === "string" ? (a.data as { title?: string }).title : ""}</span>
              <span className="text-xs text-[var(--text-faint)]">· {a.repoId !== null ? `${a.orgSlug}/${a.repoName}` : ""}</span>
            </div>
          ))}
        </div>
      )}
      {activityPage.items.length > 0 && (activityPage.hasNewer || activityPage.hasOlder) && (
        <nav aria-label="Profile activity pages" className="workspace-pagination">
          {activityPage.hasNewer && activityPage.newerCursor
            ? <Link href={pageHref(userRow.handle, {
                repoCursor: cursor,
                repoDirection: cursor ? direction : undefined,
                activityAfter: activityPage.newerCursor,
              })}>← Newer activity</Link>
            : <span />}
          {activityPage.hasOlder && activityPage.olderCursor
            ? <Link href={pageHref(userRow.handle, {
                repoCursor: cursor,
                repoDirection: cursor ? direction : undefined,
                activityBefore: activityPage.olderCursor,
              })}>Older activity →</Link>
            : <span />}
        </nav>
      )}
    </div>
  );
}

function parseActivityCursor(value: string | undefined): number | undefined {
  if (!value || !/^\d+$/.test(value)) return undefined;
  const cursor = Number(value);
  return Number.isSafeInteger(cursor) && cursor > 0 ? cursor : undefined;
}
