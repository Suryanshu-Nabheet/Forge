// Embeddings: deterministic local hashing by default, with an optional
// OpenAI-compatible provider shared by both indexing and query paths.

import { createHash } from "node:crypto";
import type { CodeChunk } from "@forge/shared";
import { aiProviderTimeoutMs } from "./config";

export const EMBED_DIM = 256;
export const MAX_EMBED_DIM = 4096;
export const MAX_EMBED_CHUNK_BYTES = 64 * 1024;
export const MAX_EMBED_RESPONSE_BYTES = 8 * 1024 * 1024;

export interface EmbeddedChunk extends CodeChunk {
  embedding: number[];
}

/** Validate persisted chunks before passing database rows into ranking or AI code. */
export function isValidEmbeddedChunks(
  value: unknown,
  expectedDimension: number | null,
): value is EmbeddedChunk[] {
  if (!Array.isArray(value)) return false;
  if (expectedDimension !== null && (!Number.isSafeInteger(expectedDimension) || expectedDimension <= 0 || expectedDimension > MAX_EMBED_DIM)) return false;
  if (expectedDimension === null && value.length > 0) return false;

  for (let index = 0; index < value.length; index++) {
    if (!Object.prototype.hasOwnProperty.call(value, index)) return false;
    const chunk: unknown = value[index];
    if (!chunk || typeof chunk !== "object" || Array.isArray(chunk)) return false;
    const row = chunk as Record<string, unknown>;
    if (typeof row.path !== "string" || !row.path.trim() ||
        typeof row.branch !== "string" || !row.branch.trim() ||
        !Number.isSafeInteger(row.lineStart) || (row.lineStart as number) < 1 ||
        !Number.isSafeInteger(row.lineEnd) || (row.lineEnd as number) < (row.lineStart as number) ||
        (row.symbol !== null && typeof row.symbol !== "string") ||
        (row.kind !== "symbol" && row.kind !== "text") ||
        typeof row.content !== "string" ||
        !Array.isArray(row.embedding) || row.embedding.length === 0 ||
        (expectedDimension !== null && row.embedding.length !== expectedDimension)) {
      return false;
    }

    // Ranking uses dot products as cosine similarity, so stored vectors must
    // remain normalized as well as finite and dimensionally consistent.
    let squaredNorm = 0;
    for (let vectorIndex = 0; vectorIndex < row.embedding.length; vectorIndex++) {
      if (!Object.prototype.hasOwnProperty.call(row.embedding, vectorIndex)) return false;
      const entry: unknown = row.embedding[vectorIndex];
      if (typeof entry !== "number" || !Number.isFinite(entry)) return false;
      squaredNorm += entry * entry;
    }
    const norm = Math.sqrt(squaredNorm);
    if (!Number.isFinite(norm) || Math.abs(norm - 1) > 0.01) return false;
  }
  return true;
}

/** Stable, non-secret identifier for the active embedding provider/model. */
export function embeddingProviderKey(): string {
  if (!process.env.FORGE_EMBEDDINGS_URL) return "local-hash-v1";
  const configuration = [
    process.env.FORGE_EMBEDDINGS_URL,
    process.env.FORGE_EMBEDDINGS_MODEL ?? "",
    process.env.FORGE_EMBEDDINGS_DIM ?? "",
  ].join("\n");
  return `api-${createHash("sha256").update(configuration).digest("hex")}`;
}

export function embeddingProviderModel(): string | null {
  return process.env.FORGE_EMBEDDINGS_URL
    ? (process.env.FORGE_EMBEDDINGS_MODEL ?? null)
    : "local-hash-v1";
}

/** Hash a token into a [0, EMBED_DIM) bucket. */
function hashToken(token: string): number {
  let h = 2166136261;
  for (let i = 0; i < token.length; i++) {
    h ^= token.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h) % EMBED_DIM;
}

/** Split identifiers: camelCase, snake_case, kebab-case → tokens. */
export function splitIdentifiers(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_\-]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
}

/** Tokenize a chunk into words + split identifiers, with light weighting. */
function tokenize(content: string, symbol: string | null): Array<{ tok: string; weight: number }> {
  const out: Array<{ tok: string; weight: number }> = [];
  const words = content.split(/[^A-Za-z0-9_$]+/).filter(Boolean);
  for (const w of words) {
    const lower = w.toLowerCase();
    out.push({ tok: lower, weight: 1 });
    if (/[a-z][A-Z]/.test(w) || w.includes("_") || w.includes("-")) {
      for (const part of splitIdentifiers(w)) {
        out.push({ tok: part.toLowerCase(), weight: 0.7 });
      }
    }
  }
  if (symbol) {
    for (const part of splitIdentifiers(symbol)) {
      out.push({ tok: part.toLowerCase(), weight: 2.0 });
    }
    out.push({ tok: symbol.toLowerCase(), weight: 2.5 });
  }
  return out;
}

/** L2-normalized deterministic embedding for one chunk. */
export function embedLocal(content: string, symbol: string | null): number[] {
  const vec = new Array<number>(EMBED_DIM).fill(0);
  for (const { tok, weight } of tokenize(content, symbol)) {
    vec[hashToken(tok)] += weight;
  }
  let norm = 0;
  for (const v of vec) norm += v * v;
  norm = Math.sqrt(norm) || 1;
  return vec.map((v) => v / norm);
}

/** Cosine similarity (vectors are unit-normalized → dot product). */
export function cosine(a: number[], b: number[]): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i]! * b[i]!;
  return dot;
}

/**
 * Embed a list of chunks. Provider precedence (feature-detected, no
 * vendor lock):
 *   1. FORGE_EMBEDDINGS_URL set  → any OpenAI-compatible embeddings
 *      endpoint (OpenAI, Voyage's compatible mode, a self-hosted
 *      Ollama/llama.cpp /v1/embeddings, …). FORGE_EMBEDDINGS_DIM, when set,
 *      validates the provider's output dimension.
 *   2. Nothing set               → the deterministic local hashing
 *      embedder (256-dim bag-of-words; offline).
 * Once an API provider is configured, failures are surfaced instead of
 * silently mixing its vectors with local vectors in the same index.
 */
export async function embedChunks(chunks: CodeChunk[], options: { signal?: AbortSignal } = {}): Promise<EmbeddedChunk[]> {
  options.signal?.throwIfAborted();
  for (const [index, chunk] of chunks.entries()) {
    if (Buffer.byteLength(chunk.content, "utf8") > MAX_EMBED_CHUNK_BYTES) {
      throw new Error(`embedding chunk ${index} exceeds the ${MAX_EMBED_CHUNK_BYTES}-byte limit`);
    }
  }
  if (process.env.FORGE_EMBEDDINGS_URL) {
    const vectors = await embedViaApi(chunks.map((chunk) => chunk.content), options.signal);
    return chunks.map((chunk, index) => ({ ...chunk, embedding: vectors[index]! }));
  }
  return chunks.map((c) => ({ ...c, embedding: embedLocal(c.content, c.symbol) }));
}

/** Embed a query with the same provider and model used to build the index. */
export async function embedQuery(text: string, options: { signal?: AbortSignal } = {}): Promise<number[]> {
  options.signal?.throwIfAborted();
  if (!process.env.FORGE_EMBEDDINGS_URL) return embedLocal(text, null);
  const [vector] = await embedViaApi([text], options.signal);
  if (!vector) throw new Error("embeddings API returned no query vector");
  return vector;
}

/**
 * POST {input: string[]} to an OpenAI-compatible embeddings endpoint.
 * Env: FORGE_EMBEDDINGS_URL, FORGE_EMBEDDINGS_MODEL,
 * FORGE_EMBEDDINGS_API_KEY (optional for self-hosted), FORGE_EMBEDDINGS_DIM
 * (optional; validates the output dimension).
 */
type EmbeddingApiResponse = { data?: Array<{ embedding?: unknown; index?: unknown }> };

async function readEmbeddingResponse(response: Response): Promise<EmbeddingApiResponse> {
  const contentLength = Number(response.headers.get("content-length"));
  if (contentLength > MAX_EMBED_RESPONSE_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`embeddings API response exceeds the ${MAX_EMBED_RESPONSE_BYTES}-byte limit`);
  }

  const reader = response.body?.getReader();
  if (!reader) throw new Error("embeddings API returned an empty response");
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > MAX_EMBED_RESPONSE_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new Error(`embeddings API response exceeds the ${MAX_EMBED_RESPONSE_BYTES}-byte limit`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error("embeddings API returned malformed UTF-8");
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
    return parsed as EmbeddingApiResponse;
  } catch {
    throw new Error("embeddings API returned malformed JSON");
  }
}

async function embedViaApi(inputs: string[], callerSignal?: AbortSignal): Promise<number[][]> {
  const url = process.env.FORGE_EMBEDDINGS_URL!;
  const configuredDim = process.env.FORGE_EMBEDDINGS_DIM;
  const expectedDim = configuredDim ? Number(configuredDim) : null;
  if (expectedDim !== null && (!Number.isSafeInteger(expectedDim) || expectedDim <= 0)) {
    throw new Error("FORGE_EMBEDDINGS_DIM must be a positive integer");
  }
  if (expectedDim !== null && expectedDim > MAX_EMBED_DIM) {
    throw new Error(`FORGE_EMBEDDINGS_DIM must not exceed ${MAX_EMBED_DIM}`);
  }
  const out: number[][] = [];
  // Batch modestly: typical endpoints cap request size.
  const BATCH = 64;
  let observedDim = expectedDim;
  for (let i = 0; i < inputs.length; i += BATCH) {
    const batch = inputs.slice(i, i + BATCH);
    callerSignal?.throwIfAborted();
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(process.env.FORGE_EMBEDDINGS_API_KEY
          ? { Authorization: `Bearer ${process.env.FORGE_EMBEDDINGS_API_KEY}` }
          : {}),
      },
      body: JSON.stringify({
        model: process.env.FORGE_EMBEDDINGS_MODEL,
        input: batch,
      }),
      signal: callerSignal
        ? AbortSignal.any([callerSignal, AbortSignal.timeout(aiProviderTimeoutMs())])
        : AbortSignal.timeout(aiProviderTimeoutMs()),
    });
    if (!res.ok) throw new Error(`embeddings API request failed with status ${res.status}`);
    const data = await readEmbeddingResponse(res);
    if (!Array.isArray(data.data) || data.data.length !== batch.length) {
      throw new Error("embeddings API returned a malformed payload");
    }
    // Responses may be out of order; re-index by the API's own index field.
    const byIndex = new Map<number, number[]>();
    for (const item of data.data) {
      if (!Number.isSafeInteger(item.index) || (item.index as number) < 0 || (item.index as number) >= batch.length) {
        throw new Error("embeddings API returned an invalid vector index");
      }
      if (byIndex.has(item.index as number) || !Array.isArray(item.embedding)) {
        throw new Error("embeddings API returned a malformed payload");
      }
      const vector = item.embedding;
      if (vector.length > MAX_EMBED_DIM) {
        throw new Error(`embedding dimension exceeds the maximum supported dimension of ${MAX_EMBED_DIM}`);
      }
      if (!vector.every((value) => typeof value === "number" && Number.isFinite(value))) {
        throw new Error("embeddings API returned a non-numeric vector");
      }
      if (observedDim === null) observedDim = vector.length;
      if (vector.length !== observedDim) {
        throw new Error(`embedding dimension mismatch (expected ${observedDim}, received ${vector.length})`);
      }
      byIndex.set(item.index as number, vector);
    }
    if (byIndex.size !== batch.length) throw new Error("embeddings API returned a malformed payload");
    for (let j = 0; j < batch.length; j++) {
      const vec = byIndex.get(j)!;
      // L2-normalize: the whole stack assumes unit vectors (dot = cosine).
      let norm = 0;
      for (const v of vec) norm += v * v;
      norm = Math.sqrt(norm);
      if (!Number.isFinite(norm) || norm === 0) throw new Error("embeddings API returned an empty vector");
      out.push(vec.map((v) => v / norm));
    }
  }
  if (inputs.length === 0) return [];
  return out;
}

/** Rank chunks by similarity to a query. */
export async function rankChunks(query: string, chunks: EmbeddedChunk[], topK = 8): Promise<EmbeddedChunk[]> {
  const qv = await embedQuery(query);
  return rankChunksByVector(qv, chunks, topK);
}

/** Rank against an already embedded query to avoid repeated provider calls. */
export function rankChunksByVector(qv: number[], chunks: EmbeddedChunk[], topK = 8): EmbeddedChunk[] {
  return chunks
    .filter((c) => c.embedding.length === qv.length)
    .map((c) => ({ c, score: cosine(qv, c.embedding) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, topK)
    .map((x) => x.c);
}
