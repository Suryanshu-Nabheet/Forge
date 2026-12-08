import { afterEach, describe, expect, it, vi } from "vitest";
import { embedChunks, embedQuery, rankChunks, embeddingProviderKey, embeddingProviderModel, aiProviderTimeoutMs, isAiProviderRateLimit, isAiProviderTimeout, isValidEmbeddedChunks, MAX_EMBED_DIM, MAX_EMBED_CHUNK_BYTES, MAX_EMBED_RESPONSE_BYTES } from "@forge/ai";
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
  it("validates persisted Q&A chunks before ranking", () => {
    const valid = { ...chunk, embedding: [0.6, 0.8] };
    expect(isValidEmbeddedChunks([valid], 2)).toBe(true);
    expect(isValidEmbeddedChunks([valid], 3)).toBe(false);
    expect(isValidEmbeddedChunks([valid], MAX_EMBED_DIM + 1)).toBe(false);
    expect(isValidEmbeddedChunks([{ ...valid, embedding: [Number.NaN, 1] }], 2)).toBe(false);
    expect(isValidEmbeddedChunks([{ ...valid, embedding: [0, 0] }], 2)).toBe(false);
    const sparseVector = [0.6, 0.8];
    delete sparseVector[1];
    expect(isValidEmbeddedChunks([{ ...valid, embedding: sparseVector }], 2)).toBe(false);
    expect(isValidEmbeddedChunks(new Array(1), 2)).toBe(false);
    expect(isValidEmbeddedChunks([{ ...valid, lineEnd: 0 }], 2)).toBe(false);
    expect(isValidEmbeddedChunks([{ ...valid, kind: "unknown" }], 2)).toBe(false);
    expect(isValidEmbeddedChunks([valid], null)).toBe(false);
    expect(isValidEmbeddedChunks([], null)).toBe(true);
  });

  it("rejects oversized chunks before contacting the embedding provider", async () => {
    vi.stubEnv("FORGE_EMBEDDINGS_URL", "https://embeddings.example.test/v1/embeddings");
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      data: [{ index: 0, embedding: [1, 0] }],
    }), { headers: { "Content-Type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);

    const oversized = { ...chunk, content: "x".repeat(MAX_EMBED_CHUNK_BYTES + 1) };
    await expect(embedChunks([oversized])).rejects.toThrow("byte limit");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects configured and provider-returned dimensions above the supported maximum", async () => {
    vi.stubEnv("FORGE_EMBEDDINGS_URL", "https://embeddings.example.test/v1/embeddings");
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      data: [{ index: 0, embedding: Array.from({ length: MAX_EMBED_DIM + 1 }, () => 1) }],
    }), { headers: { "Content-Type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);

    vi.stubEnv("FORGE_EMBEDDINGS_DIM", String(MAX_EMBED_DIM + 1));
    await expect(embedQuery("question")).rejects.toThrow("must not exceed");
    expect(fetchMock).not.toHaveBeenCalled();

    vi.stubEnv("FORGE_EMBEDDINGS_DIM", "");
    await expect(embedQuery("question")).rejects.toThrow("maximum supported dimension");
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("cancels streamed provider responses that exceed the byte limit", async () => {
    vi.stubEnv("FORGE_EMBEDDINGS_URL", "https://embeddings.example.test/v1/embeddings");
    let cancelled = false;
    const responseBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(MAX_EMBED_RESPONSE_BYTES + 1));
      },
      cancel() {
        cancelled = true;
      },
    });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(responseBody, {
      headers: { "Content-Type": "application/json" },
    })));

    await expect(embedQuery("question")).rejects.toThrow("response exceeds");
    expect(cancelled).toBe(true);
  });

  it("records a stable non-secret provider identity that changes with model or dimension", () => {
    vi.stubEnv("FORGE_EMBEDDINGS_URL", "https://user:password@embeddings.example.test/v1?token=private");
    vi.stubEnv("FORGE_EMBEDDINGS_MODEL", "model-a");
    vi.stubEnv("FORGE_EMBEDDINGS_DIM", "2");
    const key = embeddingProviderKey();

    expect(key).toMatch(/^api-[a-f0-9]{64}$/);
    expect(key).not.toContain("embeddings.example.test");
    expect(key).not.toContain("password");
    expect(key).not.toContain("private");
    expect(embeddingProviderKey()).toBe(key);
    expect(embeddingProviderModel()).toBe("model-a");

    vi.stubEnv("FORGE_EMBEDDINGS_MODEL", "model-b");
    expect(embeddingProviderKey()).not.toBe(key);
    vi.stubEnv("FORGE_EMBEDDINGS_MODEL", "model-a");
    vi.stubEnv("FORGE_EMBEDDINGS_DIM", "3");
    expect(embeddingProviderKey()).not.toBe(key);
  });

  it("uses a stable local provider identity when no API endpoint is configured", () => {
    vi.stubEnv("FORGE_EMBEDDINGS_URL", "");
    expect(embeddingProviderKey()).toBe("local-hash-v1");
    expect(embeddingProviderModel()).toBe("local-hash-v1");
  });

  it("uses a bounded configurable timeout and classifies provider limits", () => {
    vi.stubEnv("FORGE_AI_TIMEOUT_MS", "900000");
    expect(aiProviderTimeoutMs()).toBe(120_000);
    expect(isAiProviderTimeout({ name: "APIConnectionTimeoutError", message: "timed out" })).toBe(true);
    expect(isAiProviderTimeout({ name: "AbortError", message: "aborted" })).toBe(true);
    expect(isAiProviderRateLimit({ status: 429 })).toBe(true);
    expect(isAiProviderRateLimit(new Error("embeddings API request failed with status 429"))).toBe(true);
  });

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

    await expect(embedChunks([chunk])).rejects.toThrow("embeddings API request failed with status 503");
    await expect(embedQuery("question")).rejects.toThrow("embeddings API request failed with status 503");
  });

  it("applies the configured timeout to external embedding calls", async () => {
    vi.stubEnv("FORGE_AI_TIMEOUT_MS", "20");
    vi.stubEnv("FORGE_EMBEDDINGS_URL", "https://embeddings.example.test/v1/embeddings");
    const fetchMock = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
    }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(embedQuery("question")).rejects.toSatisfy((error: unknown) => isAiProviderTimeout(error));
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("rejects vectors that do not match the configured dimension", async () => {
    vi.stubEnv("FORGE_EMBEDDINGS_URL", "https://embeddings.example.test/v1/embeddings");
    vi.stubEnv("FORGE_EMBEDDINGS_DIM", "2");
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      data: [{ index: 0, embedding: [1, 0, 0] }],
    }), { headers: { "Content-Type": "application/json" } })));

    await expect(embedQuery("question")).rejects.toThrow("embedding dimension mismatch");
  });

  it("rejects a provider that changes vector dimensions between batches", async () => {
    vi.stubEnv("FORGE_EMBEDDINGS_URL", "https://embeddings.example.test/v1/embeddings");
    vi.stubEnv("FORGE_EMBEDDINGS_MODEL", "stable-model");
    let batchNumber = 0;
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      batchNumber++;
      const request = JSON.parse(String(init?.body)) as { input: string[] };
      const dimension = batchNumber === 1 ? 2 : 3;
      return new Response(JSON.stringify({
        data: request.input.map((_, index) => ({ index, embedding: Array.from({ length: dimension }, () => 1) })),
      }), { headers: { "Content-Type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetchMock);

    const chunks = Array.from({ length: 65 }, (_, index) => ({ ...chunk, content: `chunk-${index}` }));
    await expect(embedChunks(chunks)).rejects.toThrow("embedding dimension mismatch (expected 2, received 3)");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
