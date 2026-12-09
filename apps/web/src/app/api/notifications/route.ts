// GET/POST /api/notifications — activity feed for the signed-in user:
// everything on repos owned by their orgs. POST marks all read.

import { NextResponse } from "next/server";
import { and, desc, eq, gt, inArray, lt, or, sql } from "drizzle-orm";
import { db, activities, organizations, repositories, orgMembers, users, pullRequests, prReviewRequests } from "@forge/db";
import { requireUser, unauthorized } from "@/server/session";
import { countPendingReviewRequests, countUnreadNotifications } from "@/server/api";

const PAGE_SIZE = 50;
const REVIEW_PAGE_SIZE = 20;

export async function GET(request: Request) {
  const user = await requireUser();
  if (!user) return unauthorized();

  const params = new URL(request.url).searchParams;
  if (params.get("summary") === "1") {
    const unread = await countUnreadNotifications(user.id);
    return NextResponse.json({ unread }, { headers: { "Cache-Control": "private, no-store" } });
  }

  const beforeParam = params.get("before");
  const reviewBeforeParam = params.get("reviewBefore");
  let before: number | null = null;
  if (beforeParam !== null) {
    const parsedBefore = Number(beforeParam);
    if (!/^\d+$/.test(beforeParam) || !Number.isSafeInteger(parsedBefore) || parsedBefore < 1) {
      return NextResponse.json({ error: "before must be a positive notification cursor" }, { status: 400 });
    }
    before = parsedBefore;
  }
  let reviewBefore: number | null = null;
  if (reviewBeforeParam !== null) {
    const parsedReviewBefore = Number(reviewBeforeParam);
    if (!/^\d+$/.test(reviewBeforeParam) || !Number.isSafeInteger(parsedReviewBefore) || parsedReviewBefore < 1) {
      return NextResponse.json({ error: "reviewBefore must be a positive review request cursor" }, { status: 400 });
    }
    reviewBefore = parsedReviewBefore;
  }

  // Orgs the user belongs to (owned or member).
  const myOrgs = await db
    .select({ orgId: organizations.id })
    .from(organizations)
    .where(or(eq(organizations.ownerId, user.id), inArray(
      organizations.id,
      db.select({ orgId: orgMembers.orgId }).from(orgMembers).where(eq(orgMembers.userId, user.id)),
    )));
  if (myOrgs.length === 0) {
    return NextResponse.json({
      notifications: [], unread: 0, hasMore: false, nextCursor: null,
      needsReview: [], needsReviewCount: 0, needsReviewHasMore: false, needsReviewNextCursor: null,
    });
  }
  const orgIds = myOrgs.map((o) => o.orgId);

  const filters = [inArray(repositories.orgId, orgIds)];
  if (before !== null) filters.push(lt(activities.id, before));
  const rows = await db
    .select({
      id: activities.id,
      type: activities.type,
      data: activities.data,
      createdAt: activities.createdAt,
      repoName: repositories.name,
      orgSlug: organizations.slug,
      actorName: users.name,
    })
    .from(activities)
    .innerJoin(repositories, eq(repositories.id, activities.repoId))
    .innerJoin(organizations, eq(organizations.id, repositories.orgId))
    .leftJoin(users, eq(users.id, activities.userId))
    .where(and(...filters))
    .orderBy(desc(activities.id))
    .limit(PAGE_SIZE + 1);

  const hasMore = rows.length > PAGE_SIZE;
  const pageRows = hasMore ? rows.slice(0, PAGE_SIZE) : rows;

  const readRes = await db
    .select({ readAt: users.notificationsReadAt })
    .from(users)
    .where(eq(users.id, user.id))
    .limit(1);
  const readAt = readRes[0]?.readAt ?? new Date(0);

  const [unread, reviewQueue, pendingReviewCount] = await Promise.all([
    db.select({ n: sql<number>`count(*)::int` })
      .from(activities)
      .innerJoin(repositories, eq(repositories.id, activities.repoId))
      .where(and(inArray(repositories.orgId, orgIds), gt(activities.createdAt, readAt))),
    pendingReviewRequests(user.id, orgIds, reviewBefore),
    countPendingReviewRequests(user.id),
  ]);

  return NextResponse.json({
    notifications: pageRows.map((r) => ({
      id: r.id,
      type: r.type,
      data: r.data,
      repo: `${r.orgSlug}/${r.repoName}`,
      actor: r.actorName,
      createdAt: r.createdAt?.toISOString() ?? null,
      unread: r.createdAt ? r.createdAt > readAt : false,
    })),
    hasMore,
    nextCursor: hasMore ? String(pageRows[pageRows.length - 1]!.id) : null,
    unreadActivity: Number(unread[0]?.n ?? 0),
    needsReview: reviewQueue.items.map((q) => ({
      repo: `${q.orgSlug}/${q.repoName}`,
      number: q.number,
      title: q.title,
      source: q.source,
    })),
    needsReviewCount: pendingReviewCount,
    needsReviewHasMore: reviewQueue.hasMore,
    needsReviewNextCursor: reviewQueue.nextCursor,
    unread: Number(unread[0]?.n ?? 0) + pendingReviewCount,
  });
}

/**
 * "Needs your review": open PRs in the user's orgs where they have a
 * pending review request. Lives in the inbox so CODEOWNERS-assigned
 * reviewers see their queue without watching every repo.
 */
async function pendingReviewRequests(userId: number, orgIds: number[], before: number | null) {
  if (orgIds.length === 0) return { items: [], hasMore: false, nextCursor: null };
  const filters = [
    eq(prReviewRequests.userId, userId),
    eq(pullRequests.status, "open"),
    inArray(repositories.orgId, orgIds),
  ];
  if (before !== null) filters.push(lt(prReviewRequests.id, before));
  const rows = await db
    .select({
      id: prReviewRequests.id,
      number: pullRequests.number,
      title: pullRequests.title,
      orgSlug: organizations.slug,
      repoName: repositories.name,
      source: prReviewRequests.source,
    })
    .from(prReviewRequests)
    .innerJoin(pullRequests, eq(pullRequests.id, prReviewRequests.prId))
    .innerJoin(repositories, eq(repositories.id, pullRequests.repoId))
    .innerJoin(organizations, eq(organizations.id, repositories.orgId))
    .where(and(...filters))
    .orderBy(desc(prReviewRequests.id))
    .limit(REVIEW_PAGE_SIZE + 1);
  const hasMore = rows.length > REVIEW_PAGE_SIZE;
  const items = hasMore ? rows.slice(0, REVIEW_PAGE_SIZE) : rows;
  return {
    items,
    hasMore,
    nextCursor: hasMore ? String(items.at(-1)!.id) : null,
  };
}

export async function POST() {
  const user = await requireUser();
  if (!user) return unauthorized();
  await db.update(users).set({ notificationsReadAt: new Date() }).where(eq(users.id, user.id));
  return NextResponse.json({ ok: true, unread: await countPendingReviewRequests(user.id) });
}
