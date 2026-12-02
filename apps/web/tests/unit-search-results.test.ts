import { describe, it, expect } from "vitest";
import { groupSearchHits, rankSearchHits, type SearchHit } from "../src/server/search-results";

const hit = (branch: string, snippet: string, score: number): SearchHit => ({
  repo: "acme/iris",
  path: "src/auth.ts",
  branch,
  lineStart: 1,
  lineEnd: 5,
  symbol: "isExpired",
  score,
  snippet,
});

describe("semantic search result grouping", () => {
  it("drops zero-score candidates and keeps the best positive matches", () => {
    const ranked = rankSearchHits([
      { id: "none", score: 0 },
      { id: "lower", score: 0.2 },
      { id: "higher", score: 0.8 },
    ], 1);

    expect(ranked).toEqual([{ id: "higher", score: 0.8 }]);
  });

  it("groups identical chunks across branches and keeps their branch names", () => {
    const grouped = groupSearchHits([
      hit("main", "export function isExpired()", 0.8),
      hit("feature", "export function isExpired()", 0.9),
    ]);

    expect(grouped).toEqual([{
      repo: "acme/iris",
      path: "src/auth.ts",
      lineStart: 1,
      lineEnd: 5,
      symbol: "isExpired",
      score: 0.9,
      snippet: "export function isExpired()",
      branches: ["main", "feature"],
    }]);
  });

  it("keeps chunks with different content separate", () => {
    const grouped = groupSearchHits([
      hit("main", "export function isExpired()", 0.8),
      hit("feature", "export function isSessionExpired()", 0.7),
    ]);

    expect(grouped).toHaveLength(2);
  });
});
