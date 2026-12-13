// Semantic codebase Q&A: retrieval + extractive answer with citations (heuristic)
// or RAG answer via Claude (when key present).

import type { QaAnswer } from "@forge/shared";
import { aiMode } from "./client";
import { isAiProviderRateLimit, isAiProviderTimeout } from "./errors";
import { cosine, embedQuery, rankChunksByVector, type EmbeddedChunk } from "./embeddings";

// The local hash embedder can assign a small positive similarity to unrelated
// text. Requiring a modest minimum keeps weak matches out of answers and
// citations while still allowing loosely phrased relevant code to match.
const MIN_QA_RELEVANCE = 0.08;

export async function answerQuestion(
  question: string,
  chunks: EmbeddedChunk[],
  queryVector?: number[],
  options: { signal?: AbortSignal } = {},
): Promise<QaAnswer> {
  options.signal?.throwIfAborted();
  if (chunks.length === 0) {
    return {
      question,
      answer: "This repository hasn't been indexed yet (no chunks found). Push some code and try again.",
      citations: [],
      confidence: 0,
      // No model was called for an empty index, even if a Claude key exists.
      mode: "heuristic",
    };
  }
  const mode = aiMode();
  const vector = queryVector ?? await embedQuery(question, { signal: options.signal });
  const top = rankChunksByVector(vector, chunks, mode === "claude" ? 8 : 5)
    .filter((chunk) => cosine(vector, chunk.embedding) >= MIN_QA_RELEVANCE);
  if (top.length === 0) {
    return {
      question,
      answer: "No relevant indexed code was found for that question. Try different wording or rebuild the repository index.",
      citations: [],
      confidence: 0,
      mode: "heuristic",
    };
  }
  if (mode === "claude") {
    try {
      return await claudeQa(question, top, options.signal);
    } catch (err) {
      if (options.signal?.aborted) throw err;
      if (isAiProviderTimeout(err) || isAiProviderRateLimit(err)) throw err;
      console.warn("[ai] claude QA failed, falling back to heuristic:", err);
    }
  }
  return heuristicQa(question, top);
}

function heuristicQa(question: string, top: EmbeddedChunk[]): QaAnswer {
  const citations = top.map((c) => ({
    path: c.path,
    lineStart: c.lineStart,
    lineEnd: c.lineEnd,
    symbol: c.symbol,
    snippet: firstMeaningfulLines(c.content),
  }));
  const sections = top.map((c, i) => {
    const loc = `${c.path}:${c.lineStart}-${c.lineEnd}${c.symbol ? ` (\`${c.symbol}\`)` : ""}`;
    return `**${i + 1}. ${loc}**\n${firstMeaningfulLines(c.content, 6)}`;
  });
  const answer =
    `Here's where this is handled, based on the semantic index:\n\n` +
    sections.join("\n\n") +
    `\n\nThe most relevant code is ${top[0] ? `\`${top[0].path}:${top[0].lineStart}\`` : "above"}.`;
  return {
    question,
    answer,
    citations,
    confidence: Math.min(0.95, 0.4 + top.length * 0.1),
    mode: "heuristic",
  };
}

function firstMeaningfulLines(content: string, maxLines = 4): string {
  const lines = content.split("\n").filter((l) => l.trim().length > 0);
  return lines.slice(0, maxLines).join("\n");
}

async function claudeQa(question: string, chunks: EmbeddedChunk[], signal?: AbortSignal): Promise<QaAnswer> {
  const { getClaude, textOf } = await import("./client");
  const client = await getClaude();
  if (!client) return heuristicQa(question, chunks);

  const context = chunks
    .map((c, i) => `[${i}] ${c.path}:${c.lineStart}-${c.lineEnd}${c.symbol ? ` (${c.symbol})` : ""}\n${c.content.slice(0, 1500)}`)
    .join("\n\n");

  const response = await client.messages.create({
    model: "claude-sonnet-5-5",
    max_tokens: 2000,
    messages: [
      {
        role: "user",
        content: `Answer this question about a codebase using ONLY the cited excerpts. Cite every claim as [n] path:line. Question: ${question}

CODEBASE EXCERPTS:
${context}`,
      },
    ],
  }, { signal });
  const text = textOf(response);
  // Only the chunks the answer actually cites ([n] markers) become citations.
  const citedIdx = new Set<number>();
  for (const m of text.matchAll(/\[(\d+)\]/g)) {
    const n = Number(m[1]);
    if (Number.isInteger(n) && n >= 0 && n < chunks.length) citedIdx.add(n);
  }
  const citations = [...citedIdx].map((i) => {
    const c = chunks[i]!;
    return {
      path: c.path,
      lineStart: c.lineStart,
      lineEnd: c.lineEnd,
      symbol: c.symbol,
      snippet: firstMeaningfulLines(c.content),
    };
  });
  const confidence = citations.length > 0 ? Math.min(0.9, 0.5 + citations.length * 0.05) : 0.2;
  return { question, answer: text, citations, confidence, mode: "claude" };
}
