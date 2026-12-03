import { afterEach, describe, expect, it, vi } from "vitest";
import { embedChunks, embedQuery, rankChunks } from "@forge/ai";
import type { CodeChunk } from "@forge/shared";

const chunk: CodeChunk = {
  path: "src/auth.ts",
  branch: "main",
  lineStart: 1,
  lineEnd: 1,
  symbol: "authenticate",
  kind: "symbol",
  content: "authenticate a session",
};

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("configured embedding provider", () => {
  it("uses the same model and vector space for indexing and queries", async () => {
    vi.stubEnv("FORGE_EMBEDDINGS_URL", "https://embeddings.example.test/v1/embeddings");
    vi.stubEnv("FORGE_EMBEDDINGS_MODEL", "test-model");
    vi.stubEnv("FORGE_EMBEDDINGS_DIM", "2");
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body)) as { input: string[]; model: string };
      return new Response(JSON.stringify({
        data: request.input.map((text, index) => ({
          index,
          embedding: text === "question" ? [0, 2] : [2, 0],
        })),
      }), { headers: { "Content-Type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetchMock);

    const [indexed] = await embedChunks([chunk]);
    const query = await embedQuery("question");
    const ranked = await rankChunks("question", [
      { ...indexed!, path: "src/wrong.ts", embedding: [1, 0] },
      { ...indexed!, path: "src/right.ts", embedding: [0, 1] },
    ], 2);

    expect(indexed!.embedding).toEqual([1, 0]);
    expect(query).toEqual([0, 1]);
    expect(ranked[0]!.path).toBe("src/right.ts");
    expect(fetchMock).toHaveBeenCalledTimes(3);
    for (const [, init] of fetchMock.mock.calls) {
      expect(JSON.parse(String(init?.body))).toMatchObject({ model: "test-model" });
    }
  });

  it("fails clearly on provider errors instead of silently mixing local vectors", async () => {
    vi.stubEnv("FORGE_EMBEDDINGS_URL", "https://embeddings.example.test/v1/embeddings");
    vi.stubGlobal("fetch", vi.fn(async () => new Response("provider unavailable", { status: 503 })));

    await expect(embedChunks([chunk])).rejects.toThrow("embeddings API 503");
    await expect(embedQuery("question")).rejects.toThrow("embeddings API 503");
  });

  it("rejects vectors that do not match the configured dimension", async () => {
    vi.stubEnv("FORGE_EMBEDDINGS_URL", "https://embeddings.example.test/v1/embeddings");
    vi.stubEnv("FORGE_EMBEDDINGS_DIM", "2");
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      data: [{ index: 0, embedding: [1, 0, 0] }],
    }), { headers: { "Content-Type": "application/json" } })));

    await expect(embedQuery("question")).rejects.toThrow("embedding dimension mismatch");
  });
});
