import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  db: { select: vi.fn() },
  embeddings: {},
  embeddingIndexes: {},
  findVisibleRepo: vi.fn(),
  repoGitDir: vi.fn(),
  revParse: vi.fn(),
  currentUser: vi.fn(),
  aiMode: vi.fn(),
  answerQuestion: vi.fn(),
  embedQuery: vi.fn(),
  embeddingProviderKey: vi.fn(),
  isAiProviderRateLimit: vi.fn(),
  isAiProviderTimeout: vi.fn(),
  isValidEmbeddedChunks: vi.fn(),
  consumeAiUsage: vi.fn(),
  aiProviderFailureResponse: vi.fn(),
  aiUsageLimitResponse: vi.fn(),
  estimateAiTokens: vi.fn(),
}));

vi.mock("@forge/db", () => ({
  db: mocks.db,
  embeddings: mocks.embeddings,
  embeddingIndexes: mocks.embeddingIndexes,
  consumeAiUsage: mocks.consumeAiUsage,
}));
vi.mock("@forge/ai", () => ({
  aiMode: mocks.aiMode,
  answerQuestion: mocks.answerQuestion,
  embedQuery: mocks.embedQuery,
  embeddingProviderKey: mocks.embeddingProviderKey,
  isAiProviderRateLimit: mocks.isAiProviderRateLimit,
  isAiProviderTimeout: mocks.isAiProviderTimeout,
  isValidEmbeddedChunks: mocks.isValidEmbeddedChunks,
}));
vi.mock("@forge/git", () => ({ repoGitDir: mocks.repoGitDir, revParse: mocks.revParse }));
vi.mock("@/server/authz", () => ({ findVisibleRepo: mocks.findVisibleRepo }));
vi.mock("@/server/session", () => ({ currentUser: mocks.currentUser }));
vi.mock("@/server/ai-usage", () => ({
  aiProviderFailureResponse: mocks.aiProviderFailureResponse,
  aiUsageLimitResponse: mocks.aiUsageLimitResponse,
  estimateAiTokens: mocks.estimateAiTokens,
}));

import { POST } from "@/app/api/[org]/[repo]/ask/route";

const profile = {
  repoId: 1,
  branch: "main",
  status: "ready",
  providerKey: "test-provider",
  commitSha: "abc123",
  dimension: 2,
};
const chunks = [{
  path: "src/auth.ts",
  branch: "main",
  lineStart: 1,
  lineEnd: 2,
  symbol: "authenticate",
  kind: "symbol",
  content: "authenticate a session",
  embedding: [1, 0],
}];

beforeEach(() => {
  vi.clearAllMocks();
  mocks.db.select.mockImplementation(() => ({
    from: (table: unknown) => table === mocks.embeddingIndexes
      ? { where: () => ({ limit: async () => [profile] }) }
      : { where: async () => chunks },
  }));
  mocks.findVisibleRepo.mockResolvedValue({ repoId: 1, orgSlug: "acme", name: "repo", defaultBranch: "main" });
  mocks.repoGitDir.mockReturnValue("/tmp/acme-repo");
  mocks.revParse.mockResolvedValue("abc123");
  mocks.currentUser.mockResolvedValue(null);
  mocks.embeddingProviderKey.mockReturnValue("test-provider");
  mocks.isValidEmbeddedChunks.mockReturnValue(true);
  mocks.aiMode.mockReturnValue("claude");
});

afterEach(() => vi.restoreAllMocks());

describe("code Q&A client cancellation", () => {
  it("passes a disconnected request signal to query embedding and exits without starting answer generation", async () => {
    mocks.embedQuery.mockImplementation((_question: string, options?: { signal?: AbortSignal }) => new Promise((_resolve, reject) => {
      const signal = options?.signal;
      if (!signal) {
        reject(new Error("request signal was not forwarded"));
        return;
      }
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }));
    const caller = new AbortController();
    const req = new Request("http://forge.test/api/acme/repo/ask", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ question: "where is authentication handled?" }),
      signal: caller.signal,
    });
    const requestSignal = req.signal;
    const response = POST(req, { params: Promise.resolve({ org: "acme", repo: "repo" }) });

    await vi.waitFor(() => expect(mocks.embedQuery).toHaveBeenCalledOnce());
    caller.abort(new DOMException("client disconnected", "AbortError"));

    await expect(response).rejects.toMatchObject({ name: "AbortError" });
    expect(mocks.embedQuery.mock.calls[0]?.[1]?.signal).toBe(requestSignal);
    expect(requestSignal.aborted).toBe(true);
    expect(mocks.answerQuestion).not.toHaveBeenCalled();
  });
});
