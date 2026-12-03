// POST /api/search — global semantic search across repos the caller can read.
// A GiST cube index retrieves nearby projected vectors; exact cosine scores
// are calculated for a bounded set of candidates. Content is fetched only for
// the top-20 matches, and anonymous access is rate-limited per process.

import { NextResponse } from "next/server";
import { eq, inArray, or, and, desc, count, sql } from "drizzle-orm";
import { db, embeddings, embeddingIndexes, branches, repositories, organizations, orgMembers } from "@forge/db";
import { embedQuery, cosine, embeddingProviderKey, embeddingProviderModel, isAiProviderRateLimit, isAiProviderTimeout } from "@forge/ai";
import { currentUser } from "@/server/session";
import { rankSearchHits } from "@/server/search-results";
import { consumeAiUsage } from "@forge/db";
import { aiProviderFailureResponse, aiUsageLimitResponse, estimateAiTokens } from "@/server/ai-usage";

const configuredNeighbors = Number(process.env.FORGE_SEARCH_NEIGHBORS ?? 300);
const MAX_NEIGHBORS = Number.isSafeInteger(configuredNeighbors) && configuredNeighbors > 0
  ? Math.min(configuredNeighbors, 2000)
  : 300;
const MAX_ANON_PER_MIN = Number(process.env.FORGE_SEARCH_ANON_PER_MIN ?? 10);

// Tiny in-process limiter for anonymous searches (per-process, like the
// login limiter; single-replica topology is documented).
let anonWindowStart = Date.now();
let anonCount = 0;

function anonAllowed(): boolean {
  const now = Date.now();
  if (now - anonWindowStart > 60_000) {
    anonWindowStart = now;
    anonCount = 0;
  }
  return ++anonCount <= MAX_ANON_PER_MIN;
}


function visFilterFor(user: Awaited<ReturnType<typeof currentUser>>) {
  return user
    ? or(
        eq(repositories.visibility, "public"),
        eq(organizations.ownerId, user.id),
        inArray(
          repositories.orgId,
          db.select({ orgId: orgMembers.orgId }).from(orgMembers).where(eq(orgMembers.userId, user.id)),
        ),
      )
    : eq(repositories.visibility, "public");
}

/** Grep the N most recently updated visible repos (bounded work per request). */
async function grepAcrossVisible(q: string, regex: boolean, visFilter: ReturnType<typeof visFilterFor>, repoId?: number) {
  const { grepTree, revParse, repoGitDir } = await import("@forge/git");
  const scoped = repoId ? and(eq(repositories.id, repoId), visFilter) : visFilter;
  const repos = await db
    .select({ orgSlug: organizations.slug, name: repositories.name, defaultBranch: repositories.defaultBranch })
    .from(repositories)
    .innerJoin(organizations, eq(organizations.id, repositories.orgId))
    .where(scoped)
    .orderBy(desc(repositories.updatedAt))
    .limit(Number(process.env.FORGE_GREP_REPOS ?? 20));

  const matches: Array<GrepMatch & { repo: string }> = [];
  let scannedRepos = 0;
  for (const r of repos) {
    const gitDir = repoGitDir(r.orgSlug, r.name);
    const sha = await revParse(gitDir, r.defaultBranch);
    if (!sha) continue;
    scannedRepos++;
    const found = await grepTree(gitDir, sha, q, { regex, maxResults: 50 });
    for (const m of found) matches.push({ ...m, repo: `${r.orgSlug}/${r.name}` });
    if (matches.length >= 200) break;
  }
  return NextResponse.json({
    matches: matches.slice(0, 200),
    truncated: matches.length >= 200,
    scannedRepos,
  });
}

interface GrepMatch { path: string; line: number; content: string }

export async function POST(req: Request) {
  const body = (await req.json().catch(() => null)) as { q?: unknown; repoId?: unknown; mode?: unknown; regex?: unknown } | null;
  if (!body || typeof body !== "object") return NextResponse.json({ error: "invalid request body" }, { status: 400 });
  const q = typeof body.q === "string" ? body.q.trim() : "";
  if (!q) return NextResponse.json({ results: [] });
  if (q.length > 4_000) return NextResponse.json({ error: "query must be at most 4,000 characters" }, { status: 400 });
  const repoId = body.repoId === undefined
    ? undefined
    : typeof body.repoId === "number" && Number.isSafeInteger(body.repoId) && body.repoId > 0
      ? body.repoId
      : null;
  if (repoId === null) return NextResponse.json({ error: "repoId must be a positive integer" }, { status: 400 });

  const user = await currentUser();
  if (!user && !anonAllowed()) {
    return NextResponse.json(
      { error: "too many anonymous searches — sign in or wait a minute" },
      { status: 429, headers: { "Retry-After": "60" } },
    );
  }

  // Literal/regex mode: grep the most recently updated visible repos
  // (bounded), returning per-file matches. Semantic mode continues below.
  if (body.mode === "literal") {
    if (q.startsWith("-")) {
      return NextResponse.json({ error: "pattern may not start with '-'" }, { status: 400 });
    }
    const filter = visFilterFor(user);
    return grepAcrossVisible(q, body.regex === true, filter, repoId);
  }

  if (user) {
    const usage = await consumeAiUsage(user.id, estimateAiTokens(q));
    if (!usage.allowed) return aiUsageLimitResponse(usage);
  }

  const visFilter = visFilterFor(user);
  const repoScope = repoId ? and(eq(repositories.id, repoId), visFilter) : visFilter;
  const providerKey = embeddingProviderKey();
  const staleIndexFilter = and(
    sql`${branches.commitSha} IS NOT NULL AND ${branches.commitSha} <> ''`,
    sql`${embeddingIndexes.status} IS DISTINCT FROM 'queued'`,
    sql`${embeddingIndexes.status} IS DISTINCT FROM 'indexing'`,
    or(
      sql`${embeddingIndexes.status} IS DISTINCT FROM 'ready'`,
      sql`${embeddingIndexes.providerKey} IS DISTINCT FROM ${providerKey}`,
      sql`${embeddingIndexes.commitSha} IS DISTINCT FROM ${branches.commitSha}`,
    ),
  );
  const [staleCountRows, staleRows] = await Promise.all([
    db.select({ total: count() })
      .from(repositories)
      .innerJoin(organizations, eq(organizations.id, repositories.orgId))
      .leftJoin(embeddingIndexes, and(
        eq(embeddingIndexes.repoId, repositories.id),
        eq(embeddingIndexes.branch, repositories.defaultBranch),
      ))
      .leftJoin(branches, and(
        eq(branches.repoId, repositories.id),
        eq(branches.name, repositories.defaultBranch),
      ))
      .where(and(repoScope, staleIndexFilter)),
    db.select({
      orgSlug: organizations.slug,
      repoName: repositories.name,
      branch: repositories.defaultBranch,
    })
      .from(repositories)
      .innerJoin(organizations, eq(organizations.id, repositories.orgId))
      .leftJoin(embeddingIndexes, and(
        eq(embeddingIndexes.repoId, repositories.id),
        eq(embeddingIndexes.branch, repositories.defaultBranch),
      ))
      .leftJoin(branches, and(
        eq(branches.repoId, repositories.id),
        eq(branches.name, repositories.defaultBranch),
      ))
      .where(and(repoScope, staleIndexFilter))
      .orderBy(desc(repositories.updatedAt))
      .limit(21),
  ]);
  const staleIndexCount = staleCountRows[0]?.total ?? 0;
  const staleIndexes = staleRows.slice(0, 20)
    .map((row) => ({ repo: `${row.orgSlug}/${row.repoName}`, branch: row.branch }));
  const indexWarning = {
    staleIndexCount,
    indexesNeedingRebuild: staleIndexes,
    indexWarningsTruncated: staleIndexCount > staleIndexes.length,
  };

  let qv: number[];
  try {
    qv = await embedQuery(q);
  } catch (error) {
    console.error("[search] query embedding failed:", error);
    if (isAiProviderTimeout(error) || isAiProviderRateLimit(error)) return aiProviderFailureResponse(error, "semantic search");
    return NextResponse.json({ error: "semantic search is temporarily unavailable" }, { status: 503 });
  }

  // Stage 1: GiST nearest-neighbor lookup on a normalized 100-d projection.
  // Keep original vectors so JS can rerank candidates by exact cosine.
  const queryVectorLiteral = `{${qv.join(",")}}`;
  const candidates = await db
    .select({
      id: embeddings.id,
      repoId: embeddings.repoId,
      orgSlug: organizations.slug,
      repoName: repositories.name,
      path: embeddings.path,
      branch: embeddings.branch,
      lineStart: embeddings.lineStart,
      lineEnd: embeddings.lineEnd,
      symbol: embeddings.symbol,
      embedding: embeddings.embedding,
      dimension: embeddingIndexes.dimension,
    })
    .from(embeddings)
    .innerJoin(embeddingIndexes, and(
      eq(embeddingIndexes.repoId, embeddings.repoId),
      eq(embeddingIndexes.branch, embeddings.branch),
      eq(embeddingIndexes.status, "ready"),
      eq(embeddingIndexes.providerKey, providerKey),
    ))
    .innerJoin(branches, and(
      eq(branches.repoId, embeddings.repoId),
      eq(branches.name, embeddings.branch),
      eq(branches.commitSha, embeddingIndexes.commitSha),
    ))
    .innerJoin(repositories, eq(repositories.id, embeddings.repoId))
    .innerJoin(organizations, eq(organizations.id, repositories.orgId))
    .where(and(
      repoScope,
      eq(embeddings.branch, branches.name),
      eq(embeddingIndexes.dimension, qv.length),
    ))
    .orderBy(sql`${embeddings.searchEmbedding} <-> forge_embedding_projection(${queryVectorLiteral}::real[])`)
    .limit(MAX_NEIGHBORS);

  // Stage 2: score in JS (vectors are unit-normalized → dot product), keep
  // the top 20 actual matches. Unrelated zero-score chunks add noise.
  const top = rankSearchHits(
    candidates.filter((r) => r.dimension === qv.length && r.embedding.length === qv.length)
      .map((r) => ({ ...r, score: cosine(qv, r.embedding) })),
    20,
  );

  // Stage 3: fetch content ONLY for the winners.
  const ids = top.map((t) => t.id);
  const contents = ids.length
    ? await db
        .select({ id: embeddings.id, content: embeddings.content })
        .from(embeddings)
        .where(inArray(embeddings.id, ids))
    : [];
  const contentById = new Map(contents.map((c) => [c.id, c.content]));

  return NextResponse.json({
    mode: "semantic",
    embeddingModel: embeddingProviderModel() ?? "configured provider",
    results: top.map((r) => ({
      repo: `${r.orgSlug}/${r.repoName}`,
      path: r.path,
      branch: r.branch,
      lineStart: r.lineStart,
      lineEnd: r.lineEnd,
      symbol: r.symbol,
      score: Number(r.score.toFixed(4)),
      snippet: (contentById.get(r.id) ?? "").split("\n").slice(0, 4).join("\n"),
    })),
    scanned: candidates.length,
    ...indexWarning,
  });
}


