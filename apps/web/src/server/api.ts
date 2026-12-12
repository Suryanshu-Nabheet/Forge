// Server-side data access for UI pages + REST API routes.
// One module so both React server components and route handlers share logic.

import { and, asc, desc, eq, gt, ilike, inArray, lt, notInArray, or, sql } from "drizzle-orm";
import { db } from "@forge/db";
import {
  users, organizations, repositories, branches,
  pullRequests, reviewComments, intents, intentLinks, activities,
  jobRuns, jobEvents, previews, prApprovals,
  stars, watchers, forkedRepos, webhooks, webhookDeliveries as webhookDeliveriesTable,
} from "@forge/db";
import type {
  RepoSummary, PrSummary, IntentSummary, DiffFile, CommitInfo, TreeEntry,
  WebhookSummary, WebhookDeliverySummary, WebhookEventName,
} from "@forge/shared";
import {
  lsTree, catFileText, catFileType, isBinary, revParse, revListCommits, diffCommits,
} from "@forge/git";

// ---------- repos ----------

export async function listRepos(userId: number | null, limit = 100): Promise<RepoSummary[]> {
  const rows = await db
    .select({
      id: repositories.id,
      orgSlug: organizations.slug,
      name: repositories.name,
      description: repositories.description,
      visibility: repositories.visibility,
      defaultBranch: repositories.defaultBranch,
      updatedAt: repositories.updatedAt,
      openPrCount: sql<number>`(SELECT count(*) FROM pull_requests pr WHERE pr.repo_id = ${repositories.id} AND pr.status = 'open')`,
      openIntentCount: sql<number>`(SELECT count(*) FROM intents i WHERE i.repo_id = ${repositories.id} AND i.status NOT IN ('done','closed'))`,
    })
    .from(repositories)
    .innerJoin(organizations, eq(organizations.id, repositories.orgId))
    // Visibility filter: public repos for everyone; private repos only
    // for the owning org's members/owner (mirrors the authz core).
    .where(or(
      eq(repositories.visibility, "public"),
      userId === null
        ? sql`false`
        : or(
            eq(organizations.ownerId, userId),
            sql`EXISTS (SELECT 1 FROM org_members m WHERE m.org_id = ${repositories.orgId} AND m.user_id = ${userId})`,
          ),
    ))
    .orderBy(desc(repositories.updatedAt))
    .limit(limit);
  return rows.map((r) => ({
    id: r.id,
    orgSlug: r.orgSlug,
    name: r.name,
    description: r.description,
    visibility: r.visibility,
    defaultBranch: r.defaultBranch,
    openPrCount: Number(r.openPrCount),
    openIntentCount: Number(r.openIntentCount),
    updatedAt: r.updatedAt?.toISOString() ?? null,
  }));
}

export interface RepoListCursor {
  /** Exact PostgreSQL timestamp text keeps keyset paging stable below millisecond precision. */
  updatedAt: string;
  id: number;
}

export interface RepoListPage {
  repos: RepoSummary[];
  hasOlder: boolean;
  hasNewer: boolean;
  olderCursor: RepoListCursor | null;
  newerCursor: RepoListCursor | null;
}

export interface RepoListPageOptions {
  cursor?: RepoListCursor;
  direction?: "older" | "newer";
  limit?: number;
  query?: string;
}

/**
 * Paginate repositories visible to the user, ordered by most recently updated.
 * The extra row tells the caller whether another page exists without running
 * an unbounded count query.
 */
export async function listReposPage(userId: number | null, options: RepoListPageOptions = {}): Promise<RepoListPage> {
  return pageRepos(repositoriesVisibleToUser(userId), options);
}

/** Paginate a profile's repositories after applying the viewer's visibility policy. */
export async function listProfileReposPage(
  profileUserId: number,
  profileHandle: string,
  viewerUserId: number | null,
  options: RepoListPageOptions = {},
): Promise<RepoListPage> {
  return pageRepos(profileRepositoriesWhere(profileUserId, profileHandle, viewerUserId), options);
}

export interface ProfileActivityPage {
  items: Array<{
    id: number;
    repoId: number | null;
    type: string;
    data: Record<string, unknown>;
    createdAt: Date;
    orgSlug: string;
    repoName: string;
  }>;
  hasOlder: boolean;
  hasNewer: boolean;
  olderCursor: number | null;
  newerCursor: number | null;
}

/** Page a profile owner's activity while applying repo visibility before the cursor limit. */
export async function listProfileActivityPage(
  profileUserId: number,
  profileHandle: string,
  viewerUserId: number | null,
  options: { before?: number; after?: number; limit?: number } = {},
): Promise<ProfileActivityPage> {
  const cursorDirection = options.after !== undefined ? "newer" : options.before !== undefined ? "older" : "latest";
  const cursorWhere = cursorDirection === "newer" ? gt(activities.id, options.after!)
    : cursorDirection === "older" ? lt(activities.id, options.before!)
      : undefined;
  const limit = Number.isSafeInteger(options.limit) && options.limit! > 0
    ? Math.min(options.limit!, 100)
    : 20;
  const rows = await db
    .select({
      id: activities.id,
      repoId: activities.repoId,
      type: activities.type,
      data: activities.data,
      createdAt: activities.createdAt,
      orgSlug: organizations.slug,
      repoName: repositories.name,
    })
    .from(activities)
    .innerJoin(repositories, eq(repositories.id, activities.repoId))
    .innerJoin(organizations, eq(organizations.id, repositories.orgId))
    .where(and(
      eq(activities.userId, profileUserId),
      profileRepositoriesWhere(profileUserId, profileHandle, viewerUserId),
      cursorWhere,
    ))
    .orderBy(cursorDirection === "newer" ? asc(activities.id) : desc(activities.id))
    .limit(limit + 1);
  const hasExtra = rows.length > limit;
  const pageRows = rows.slice(0, limit);
  if (cursorDirection === "newer") pageRows.reverse();

  return {
    items: pageRows,
    hasOlder: cursorDirection === "newer" ? options.after !== undefined : hasExtra,
    hasNewer: cursorDirection === "older" ? options.before !== undefined : cursorDirection === "newer" && hasExtra,
    olderCursor: pageRows.at(-1)?.id ?? null,
    newerCursor: pageRows[0]?.id ?? null,
  };
}

function profileRepositoriesWhere(profileUserId: number, profileHandle: string, viewerUserId: number | null) {
  return and(
    or(eq(organizations.ownerId, profileUserId), eq(organizations.slug, profileHandle)),
    repositoriesVisibleToUser(viewerUserId),
  )!;
}

function repositoriesVisibleToUser(userId: number | null) {
  return or(
    eq(repositories.visibility, "public"),
    userId === null
      ? sql`false`
      : or(
          eq(organizations.ownerId, userId),
          sql`EXISTS (SELECT 1 FROM org_members m WHERE m.org_id = ${repositories.orgId} AND m.user_id = ${userId})`,
        ),
  )!;
}

/** Paginate public or member-visible repositories within an organization. */
export async function listOrgReposPage(
  orgId: number,
  includePrivate: boolean,
  options: RepoListPageOptions = {},
): Promise<RepoListPage> {
  return pageRepos(
    and(eq(repositories.orgId, orgId), includePrivate ? undefined : eq(repositories.visibility, "public"))!,
    options,
  );
}

async function pageRepos(where: NonNullable<ReturnType<typeof and>>, options: RepoListPageOptions): Promise<RepoListPage> {
  const limit = Number.isSafeInteger(options.limit) && options.limit! > 0
    ? Math.min(options.limit!, 100)
    : 30;
  const direction = options.direction ?? "older";
  const cursor = options.cursor;
  const timestamp = cursor ? sql`${cursor.updatedAt}::timestamptz` : undefined;
  const cursorFilter = cursor && timestamp
    ? direction === "newer"
      ? or(
          sql`${repositories.updatedAt} > ${timestamp}`,
          and(sql`${repositories.updatedAt} = ${timestamp}`, gt(repositories.id, cursor.id)),
        )
      : or(
          sql`${repositories.updatedAt} < ${timestamp}`,
          and(sql`${repositories.updatedAt} = ${timestamp}`, lt(repositories.id, cursor.id)),
        )
    : undefined;
  const rows = await db
    .select({
      id: repositories.id,
      orgSlug: organizations.slug,
      name: repositories.name,
      description: repositories.description,
      visibility: repositories.visibility,
      defaultBranch: repositories.defaultBranch,
      updatedAt: repositories.updatedAt,
      cursorUpdatedAt: sql<string>`${repositories.updatedAt}::text`,
      openPrCount: sql<number>`(SELECT count(*) FROM pull_requests pr WHERE pr.repo_id = ${repositories.id} AND pr.status = 'open')`,
      openIntentCount: sql<number>`(SELECT count(*) FROM intents i WHERE i.repo_id = ${repositories.id} AND i.status NOT IN ('done','closed'))`,
    })
    .from(repositories)
    .innerJoin(organizations, eq(organizations.id, repositories.orgId))
    .where(and(where, cursorFilter, repoSearchFilter(options.query)))
    .orderBy(
      direction === "newer" ? asc(repositories.updatedAt) : desc(repositories.updatedAt),
      direction === "newer" ? asc(repositories.id) : desc(repositories.id),
    )
    .limit(limit + 1);

  const hasExtra = rows.length > limit;
  const pageRows = rows.slice(0, limit);
  if (direction === "newer") pageRows.reverse();
  const repos = pageRows.map((r) => ({
    id: r.id,
    orgSlug: r.orgSlug,
    name: r.name,
    description: r.description,
    visibility: r.visibility,
    defaultBranch: r.defaultBranch,
    openPrCount: Number(r.openPrCount),
    openIntentCount: Number(r.openIntentCount),
    updatedAt: r.updatedAt.toISOString(),
  }));
  const makeCursor = (row: (typeof pageRows)[number] | undefined): RepoListCursor | null =>
    row ? { updatedAt: row.cursorUpdatedAt, id: row.id } : null;

  return {
    repos,
    hasOlder: direction === "newer" ? Boolean(cursor) : hasExtra,
    hasNewer: direction === "older" ? Boolean(cursor) : hasExtra,
    olderCursor: makeCursor(pageRows.at(-1)),
    newerCursor: makeCursor(pageRows[0]),
  };
}

function repoSearchFilter(query: string | undefined) {
  const value = query?.trim().slice(0, 100).replace(/[\\%_]/g, (character) => "\\" + character);
  if (!value) return undefined;
  const pattern = "%" + value + "%";
  return or(
    ilike(organizations.slug, pattern),
    ilike(repositories.name, pattern),
    ilike(repositories.description, pattern),
  );
}

export async function findRepo(orgSlug: string, repoName: string) {
  const rows = await db
    .select({
      id: repositories.id,
      orgSlug: organizations.slug,
      orgName: organizations.name,
      name: repositories.name,
      description: repositories.description,
      visibility: repositories.visibility,
      defaultBranch: repositories.defaultBranch,
    })
    .from(repositories)
    .innerJoin(organizations, eq(organizations.id, repositories.orgId))
    .where(and(eq(organizations.slug, orgSlug), eq(repositories.name, repoName)))
    .limit(1);
  return rows[0] ?? null;
}

export async function listBranchesDb(repoId: number): Promise<string[]> {
  const rows = await db.select({ name: branches.name }).from(branches).where(eq(branches.repoId, repoId));
  return rows.map((r) => r.name);
}

export async function branchExistsDb(repoId: number, name: string): Promise<boolean> {
  const rows = await db.select({ name: branches.name })
    .from(branches)
    .where(and(eq(branches.repoId, repoId), eq(branches.name, name)))
    .limit(1);
  return rows.length > 0;
}

export async function countBranchesDb(repoId: number): Promise<number> {
  const rows = await db.select({ count: sql<number>`count(*)::int` })
    .from(branches)
    .where(eq(branches.repoId, repoId));
  return rows[0]?.count ?? 0;
}

export async function resolveBranchSha(gitDir: string, branch: string | null, repoDefault: string): Promise<string | null> {
  const sha = await revParse(gitDir, branch ?? repoDefault);
  return sha ?? revParse(gitDir, repoDefault);
}

export async function repoTree(gitDir: string, sha: string, path: string): Promise<TreeEntry[]> {
  return lsTree(gitDir, sha, path);
}

export async function repoBlob(gitDir: string, sha: string, path: string): Promise<{ content: string | null; isBinary: boolean } | null> {
  const blobSha = await revParse(gitDir, `${sha}:${path}`);
  if (!blobSha) return null;
  if (await catFileType(gitDir, blobSha) !== "blob") return null;
  const binary = await isBinary(gitDir, blobSha);
  if (binary) return { content: null, isBinary: true };
  const content = await catFileText(gitDir, blobSha);
  return { content, isBinary: false };
}

// ---------- commits ----------

export async function repoCommits(gitDir: string, branchSha: string, limit = 30, skip = 0): Promise<CommitInfo[]> {
  const raw = await revListCommits(gitDir, branchSha, limit, skip);
  return raw.map((c) => ({
    sha: c.sha,
    message: c.message,
    authorName: c.authorName,
    authorEmail: c.authorEmail,
    authoredAt: c.authoredAt,
    committedAt: c.committedAt,
    parentShas: c.parentShas,
  }));
}

// ---------- PRs ----------

export interface NumberedListOptions {
  before?: number;
  after?: number;
  limit?: number;
  state?: "all" | "open" | "closed";
  query?: string;
}

export interface NumberedListPage<T> {
  items: T[];
  counts: { all: number; open: number; closed: number };
  hasOlder: boolean;
  hasNewer: boolean;
}

export async function listPrsPage(repoId: number, options: NumberedListOptions = {}): Promise<NumberedListPage<PrSummary>> {
  const query = options.query?.trim().slice(0, 100) ?? "";
  const pattern = query ? `%${escapeLikeQuery(query)}%` : "";
  const searchWhere = query ? or(
    ilike(pullRequests.title, pattern),
    ilike(users.handle, pattern),
    ilike(users.name, pattern),
    ilike(pullRequests.headBranch, pattern),
    ilike(pullRequests.baseBranch, pattern),
    ilike(pullRequests.reviewMode, pattern),
    ilike(pullRequests.status, pattern),
    sql`${pullRequests.number}::text ILIKE ${pattern}`,
  ) : undefined;
  const baseWhere = and(eq(pullRequests.repoId, repoId), searchWhere)!;
  const allRows = await db
    .select({
      all: sql<number>`count(*)::int`,
      open: sql<number>`count(*) FILTER (WHERE ${pullRequests.status} = 'open')::int`,
      closed: sql<number>`count(*) FILTER (WHERE ${pullRequests.status} <> 'open')::int`,
    })
    .from(pullRequests)
    .leftJoin(users, eq(users.id, pullRequests.authorId))
    .where(baseWhere);
  const counts = {
    all: Number(allRows[0]?.all ?? 0),
    open: Number(allRows[0]?.open ?? 0),
    closed: Number(allRows[0]?.closed ?? 0),
  };
  const stateWhere = options.state === "open" ? eq(pullRequests.status, "open")
    : options.state === "closed" ? notInArray(pullRequests.status, ["open"])
      : undefined;
  const cursorDirection = options.after !== undefined ? "newer" : options.before !== undefined ? "older" : "latest";
  const cursorWhere = cursorDirection === "newer" ? gt(pullRequests.number, options.after!)
    : cursorDirection === "older" ? lt(pullRequests.number, options.before!)
      : undefined;
  const limit = boundedListLimit(options.limit);
  const rows = await db
    .select({
      id: pullRequests.id,
      number: pullRequests.number,
      repoId: pullRequests.repoId,
      title: pullRequests.title,
      status: pullRequests.status,
      baseBranch: pullRequests.baseBranch,
      headBranch: pullRequests.headBranch,
      riskScore: pullRequests.riskScore,
      riskSummary: pullRequests.riskSummary,
      reviewMode: pullRequests.reviewMode,
      headSha: pullRequests.headSha,
      createdAt: pullRequests.createdAt,
      authorHandle: users.handle,
      authorName: users.name,
    })
    .from(pullRequests)
    .leftJoin(users, eq(users.id, pullRequests.authorId))
    .where(and(baseWhere, stateWhere, cursorWhere))
    .orderBy(cursorDirection === "newer" ? asc(pullRequests.number) : desc(pullRequests.number))
    .limit(limit + 1);
  const hasExtra = rows.length > limit;
  const selected = rows.slice(0, limit);
  const items = (cursorDirection === "newer" ? selected.reverse() : selected).map((r) => ({
    ...r,
    authorHandle: r.authorHandle ?? "ghost",
    authorName: r.authorName ?? "Unknown",
    createdAt: r.createdAt.toISOString(),
  }));
  return {
    items,
    counts,
    hasOlder: cursorDirection === "newer" ? options.after !== undefined : hasExtra,
    hasNewer: cursorDirection === "older" ? options.before !== undefined : cursorDirection === "newer" && hasExtra,
  };
}

export async function getPr(repoId: number, number: number) {
  const rows = await db.select().from(pullRequests)
    .where(and(eq(pullRequests.repoId, repoId), eq(pullRequests.number, number)))
    .limit(1);
  return rows[0] ?? null;
}

export async function prDiff(gitDir: string, baseSha: string | null, headSha: string | null): Promise<DiffFile[]> {
  if (!baseSha || !headSha) return [];
  return diffCommits(gitDir, baseSha, headSha);
}

export async function prComments(prId: number) {
  return db
    .select({
      id: reviewComments.id,
      prId: reviewComments.prId,
      intentId: reviewComments.intentId,
      inReplyTo: reviewComments.inReplyTo,
      commitSha: reviewComments.commitSha,
      path: reviewComments.path,
      line: reviewComments.line,
      side: reviewComments.side,
      body: reviewComments.body,
      kind: reviewComments.kind,
      severity: reviewComments.severity,
      authorId: reviewComments.authorId,
      authorHandle: users.handle,
      authorName: users.name,
      resolvedAt: reviewComments.resolvedAt,
      resolvedBy: reviewComments.resolvedBy,
      createdAt: reviewComments.createdAt,
    })
    .from(reviewComments)
    .leftJoin(users, eq(users.id, reviewComments.authorId))
    .where(eq(reviewComments.prId, prId))
    .orderBy(reviewComments.id);
}

export async function listApprovals(prId: number): Promise<Array<{ state: string; by: string; handle: string }>> {
  return db
    .select({ state: prApprovals.state, by: users.name, handle: users.handle })
    .from(prApprovals)
    .innerJoin(users, eq(users.id, prApprovals.userId))
    .where(eq(prApprovals.prId, prId))
    .orderBy(desc(prApprovals.createdAt));
}

export async function prPreviews(prId: number) {
  const rows = await db.select().from(previews).where(eq(previews.prId, prId)).orderBy(desc(previews.id)).limit(5);
  // Older builds used "running" for a successful check without a live URL.
  return rows.map((preview) => {
    const expired = preview.expiresAt !== null && preview.expiresAt.getTime() <= Date.now();
    if (expired && preview.status === "running") return { ...preview, status: "exited" as const, url: null };
    return preview.status === "running" && !preview.url
      ? { ...preview, status: "succeeded" as const }
      : preview;
  });
}

export const PR_JOB_EVENT_PAGE_SIZE = 200;

export async function prJobEventPage(prId: number, before?: number) {
  const rows = await db.select({
    id: jobEvents.id,
    level: jobEvents.level,
    message: jobEvents.message,
  })
    .from(jobEvents)
    .innerJoin(jobRuns, eq(jobRuns.id, jobEvents.jobRunId))
    .where(before === undefined
      ? eq(jobRuns.prId, prId)
      : and(eq(jobRuns.prId, prId), lt(jobEvents.id, before)))
    .orderBy(desc(jobEvents.id))
    .limit(PR_JOB_EVENT_PAGE_SIZE + 1);
  const hasMore = rows.length > PR_JOB_EVENT_PAGE_SIZE;
  const events = rows.slice(0, PR_JOB_EVENT_PAGE_SIZE).reverse();
  return {
    events,
    hasMore,
    before: events[0]?.id ?? null,
  };
}

// ---------- notifications ----------

/** Inbox badge count: unread activity plus open pull requests assigned for review. */
export async function countUnreadNotifications(userId: number): Promise<number> {
  const [activityRows, reviewRows] = await Promise.all([db.execute(sql`
    SELECT count(*)::int AS n
    FROM activities a
    JOIN repositories r ON r.id = a.repo_id
    JOIN organizations o ON o.id = r.org_id
    WHERE (o.owner_id = ${userId} OR o.id IN (
        SELECT org_id FROM org_members WHERE user_id = ${userId}
      ))
      AND a.created_at > (SELECT notifications_read_at FROM users WHERE id = ${userId})
  `), db.execute(sql`
    SELECT count(*)::int AS n
    FROM pr_review_requests rr
    JOIN pull_requests pr ON pr.id = rr.pr_id
    JOIN repositories r ON r.id = pr.repo_id
    JOIN organizations o ON o.id = r.org_id
    WHERE rr.user_id = ${userId}
      AND pr.status = 'open'
      AND (o.owner_id = ${userId} OR o.id IN (
        SELECT org_id FROM org_members WHERE user_id = ${userId}
      ))
  `)]);
  const activityCount = Number((activityRows.rows[0] as { n: number } | undefined)?.n ?? 0);
  const reviewCount = Number((reviewRows.rows[0] as { n: number } | undefined)?.n ?? 0);
  return activityCount + reviewCount;
}

export async function countPendingReviewRequests(userId: number): Promise<number> {
  const rows = await db.execute(sql`
    SELECT count(*)::int AS n
    FROM pr_review_requests rr
    JOIN pull_requests pr ON pr.id = rr.pr_id
    JOIN repositories r ON r.id = pr.repo_id
    JOIN organizations o ON o.id = r.org_id
    WHERE rr.user_id = ${userId}
      AND pr.status = 'open'
      AND (o.owner_id = ${userId} OR o.id IN (
        SELECT org_id FROM org_members WHERE user_id = ${userId}
      ))
  `);
  return Number((rows.rows[0] as { n: number } | undefined)?.n ?? 0);
}

// ---------- intents ----------

export async function listIntentsPage(repoId: number, options: NumberedListOptions = {}): Promise<NumberedListPage<IntentSummary>> {
  const query = options.query?.trim().slice(0, 100) ?? "";
  const pattern = query ? `%${escapeLikeQuery(query)}%` : "";
  const searchWhere = query ? or(
    ilike(intents.title, pattern),
    ilike(users.handle, pattern),
    ilike(intents.branchName, pattern),
    ilike(intents.kind, pattern),
    sql`${intents.number}::text ILIKE ${pattern}`,
    sql`EXISTS (
      SELECT 1 FROM jsonb_array_elements_text(${intents.labels}) AS issue_label(value)
      WHERE issue_label.value ILIKE ${pattern}
    )`,
  ) : undefined;
  const baseWhere = and(eq(intents.repoId, repoId), searchWhere)!;
  const allRows = await db
    .select({
      all: sql<number>`count(*)::int`,
      open: sql<number>`count(*) FILTER (WHERE ${intents.status} NOT IN ('done', 'closed'))::int`,
      closed: sql<number>`count(*) FILTER (WHERE ${intents.status} IN ('done', 'closed'))::int`,
    })
    .from(intents)
    .leftJoin(users, eq(users.id, intents.authorId))
    .where(baseWhere);
  const counts = {
    all: Number(allRows[0]?.all ?? 0),
    open: Number(allRows[0]?.open ?? 0),
    closed: Number(allRows[0]?.closed ?? 0),
  };
  const stateWhere = options.state === "open" ? notInArray(intents.status, ["done", "closed"])
    : options.state === "closed" ? inArray(intents.status, ["done", "closed"])
      : undefined;
  const cursorDirection = options.after !== undefined ? "newer" : options.before !== undefined ? "older" : "latest";
  const cursorWhere = cursorDirection === "newer" ? gt(intents.number, options.after!)
    : cursorDirection === "older" ? lt(intents.number, options.before!)
      : undefined;
  const limit = boundedListLimit(options.limit);
  const rows = await db
    .select({
      id: intents.id,
      number: intents.number,
      repoId: intents.repoId,
      title: intents.title,
      status: intents.status,
      kind: intents.kind,
      labels: intents.labels,
      triageMode: intents.triageMode,
      branchName: intents.branchName,
      linkedPrId: intents.linkedPrId,
      planState: intents.planState,
      createdAt: intents.createdAt,
      authorHandle: users.handle,
    })
    .from(intents)
    .leftJoin(users, eq(users.id, intents.authorId))
    .where(and(baseWhere, stateWhere, cursorWhere))
    .orderBy(cursorDirection === "newer" ? asc(intents.number) : desc(intents.number))
    .limit(limit + 1);
  const hasExtra = rows.length > limit;
  const selected = rows.slice(0, limit);
  const items = (cursorDirection === "newer" ? selected.reverse() : selected).map((r) => ({
    id: r.id,
    number: r.number,
    repoId: r.repoId,
    title: r.title,
    status: r.status,
    kind: r.kind,
    authorHandle: r.authorHandle ?? "ghost",
    labels: r.labels,
    triageMode: r.triageMode,
    branchName: r.branchName,
    linkedPrId: r.linkedPrId,
    hasPlan: r.planState === "ready",
    createdAt: r.createdAt.toISOString(),
  }));
  return {
    items,
    counts,
    hasOlder: cursorDirection === "newer" ? options.after !== undefined : hasExtra,
    hasNewer: cursorDirection === "older" ? options.before !== undefined : cursorDirection === "newer" && hasExtra,
  };
}

function escapeLikeQuery(query: string): string {
  return query.replace(/[\\%_]/g, "\\$&");
}

function boundedListLimit(limit?: number): number {
  return Number.isSafeInteger(limit) && limit! > 0 ? Math.min(limit!, 100) : 30;
}

export async function getIntent(repoId: number, number: number) {
  const rows = await db.select().from(intents)
    .where(and(eq(intents.repoId, repoId), eq(intents.number, number)))
    .limit(1);
  return rows[0] ?? null;
}

export async function intentLinksFor(intentId: number) {
  return db.select().from(intentLinks).where(eq(intentLinks.intentId, intentId));
}

// ---------- activity ----------

/** Activity across repos the user can read (public + their orgs). */
export async function recentActivity(limit = 20, userId: number | null = null) {
  return db
    .select({
      id: activities.id,
      repoId: activities.repoId,
      userId: activities.userId,
      type: activities.type,
      data: activities.data,
      createdAt: activities.createdAt,
      orgSlug: organizations.slug,
      repoName: repositories.name,
      actorName: users.name,
    })
    .from(activities)
    .innerJoin(repositories, eq(repositories.id, activities.repoId))
    .innerJoin(organizations, eq(organizations.id, repositories.orgId))
    .leftJoin(users, eq(users.id, activities.userId))
    .where(or(
      eq(repositories.visibility, "public"),
      userId === null
        ? sql`false`
        : or(
            eq(organizations.ownerId, userId),
            sql`EXISTS (SELECT 1 FROM org_members m WHERE m.org_id = ${repositories.orgId} AND m.user_id = ${userId})`,
          ),
    ))
    .orderBy(desc(activities.id))
    .limit(limit);
}

// ---------- social: stars / watchers / forks ----------

export async function repoSocial(repoId: number, userId: number | null): Promise<{
  stars: number;
  watchers: number;
  forks: number;
  starred: boolean;
  watching: boolean;
}> {
  const [starCount, watchCount, forkCount] = await Promise.all([
    db.select({ n: sql<number>`count(*)::int` }).from(stars).where(eq(stars.repoId, repoId)),
    db.select({ n: sql<number>`count(*)::int` }).from(watchers).where(eq(watchers.repoId, repoId)),
    db.select({ n: sql<number>`count(*)::int` }).from(forkedRepos).where(eq(forkedRepos.forkedFromRepoId, repoId)),
  ]);
  let starred = false;
  let watching = false;
  if (userId) {
    const [s, w] = await Promise.all([
      db.select({ id: stars.id }).from(stars).where(and(eq(stars.repoId, repoId), eq(stars.userId, userId))).limit(1),
      db.select({ id: watchers.id }).from(watchers).where(and(eq(watchers.repoId, repoId), eq(watchers.userId, userId))).limit(1),
    ]);
    starred = s.length > 0;
    watching = w.length > 0;
  }
  return {
    stars: Number(starCount[0]?.n ?? 0),
    watchers: Number(watchCount[0]?.n ?? 0),
    forks: Number(forkCount[0]?.n ?? 0),
    starred,
    watching,
  };
}

/** Open issue and pull request totals shown in repository navigation. */
export async function repoOpenCounts(repoId: number): Promise<{ issues: number; pullRequests: number }> {
  const [counts] = await db
    .select({
      issues: sql<number>`(SELECT count(*)::int FROM intents WHERE repo_id = ${repoId} AND status NOT IN ('done', 'closed'))`,
      pullRequests: sql<number>`(SELECT count(*)::int FROM pull_requests WHERE repo_id = ${repoId} AND status = 'open')`,
    })
    .from(repositories)
    .where(eq(repositories.id, repoId))
    .limit(1);
  return {
    issues: Number(counts?.issues ?? 0),
    pullRequests: Number(counts?.pullRequests ?? 0),
  };
}

/** Fork lineage info for a repo: where it forked from (if anywhere). */
export async function forkParent(repoId: number): Promise<{ orgSlug: string; name: string } | null> {
  const rows = await db
    .select({ orgSlug: organizations.slug, name: repositories.name })
    .from(forkedRepos)
    .innerJoin(repositories, eq(repositories.id, forkedRepos.forkedFromRepoId))
    .innerJoin(organizations, eq(organizations.id, repositories.orgId))
    .where(eq(forkedRepos.repoId, repoId))
    .limit(1);
  return rows[0] ?? null;
}

// ---------- webhooks ----------

export async function listWebhooks(repoId: number): Promise<WebhookSummary[]> {
  const rows = await db.select().from(webhooks).where(eq(webhooks.repoId, repoId)).orderBy(desc(webhooks.id));
  return rows.map((w) => ({
    id: w.id,
    url: w.url,
    events: (w.events ?? []) as WebhookEventName[],
    active: w.active,
    createdAt: w.createdAt.toISOString(),
  }));
}

export async function webhookDeliveries(webhookId: number, limit = 20): Promise<WebhookDeliverySummary[]> {
  const rows = await db.select().from(webhookDeliveriesTable)
    .where(eq(webhookDeliveriesTable.webhookId, webhookId))
    .orderBy(desc(webhookDeliveriesTable.id))
    .limit(limit);
  return rows.map((d) => ({
    id: d.id,
    webhookId: d.webhookId,
    event: d.event,
    status: d.status,
    responseStatus: d.responseStatus,
    durationMs: d.durationMs,
    error: d.error,
    createdAt: d.createdAt.toISOString(),
  }));
}

// ---------- compare ----------

/** Parse a compare range like "base...head" or "base..head" into two revs. */
export function parseCompareRange(range: string): { base: string; head: string } | null {
  const three = /^(\S+)\.\.\.(\S+)$/.exec(range);
  if (three) return { base: three[1]!, head: three[2]! };
  const two = /^(\S+)\.\.(\S+)$/.exec(range);
  if (two) return { base: two[1]!, head: two[2]! };
  return null;
}
