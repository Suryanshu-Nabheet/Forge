export interface SearchHit {
  repo: string;
  path: string;
  branch: string;
  lineStart: number;
  lineEnd: number;
  symbol: string | null;
  score: number;
  snippet: string;
}

export interface GroupedSearchHit extends Omit<SearchHit, "branch"> {
  branches: string[];
}

/** Return the highest-scoring non-zero matches, capped for a readable result list. */
export function rankSearchHits<T extends { score: number }>(hits: T[], limit = 20): T[] {
  return hits
    .filter((hit) => hit.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

/** Merge identical code chunks indexed from multiple branches into one result. */
export function groupSearchHits(hits: SearchHit[]): GroupedSearchHit[] {
  const grouped = new Map<string, GroupedSearchHit>();
  for (const hit of hits) {
    const key = JSON.stringify([hit.repo, hit.path, hit.lineStart, hit.lineEnd, hit.symbol, hit.snippet]);
    const existing = grouped.get(key);
    if (existing) {
      if (!existing.branches.includes(hit.branch)) existing.branches.push(hit.branch);
      existing.score = Math.max(existing.score, hit.score);
      continue;
    }
    const { branch, ...result } = hit;
    grouped.set(key, { ...result, branches: [branch] });
  }
  return [...grouped.values()];
}
