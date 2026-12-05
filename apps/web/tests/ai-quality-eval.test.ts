// Deterministic quality set for the AI paths. Keep these representative
// examples stable so precision, recall, retrieval, and citation regressions
// are visible in the normal test run.

import { afterEach, describe, expect, it, vi } from "vitest";
import { answerQuestion, embedLocal, heuristicReview, rankChunksByVector, triageLabels } from "@forge/ai";
import type { CodeChunk, DiffFile } from "@forge/shared";
import type { EmbeddedChunk } from "@forge/ai";

function addedFile(path: string, content: string): DiffFile {
  return {
    path,
    oldPath: path,
    newPath: path,
    status: "modified",
    additions: 1,
    deletions: 0,
    isBinary: false,
    hunks: [{
      oldStart: 1,
      oldLines: 0,
      newStart: 1,
      newLines: 1,
      lines: [{ type: "add", oldLine: null, newLine: 1, content }],
    }],
  };
}

function chunk(input: Omit<CodeChunk, "branch" | "kind">): EmbeddedChunk {
  const value = { ...input, branch: "main", kind: "symbol" as const };
  return { ...value, embedding: embedLocal(value.content, value.symbol) };
}

afterEach(() => vi.unstubAllEnvs());

describe("AI quality evaluation set", () => {
  it("measures review false positives and missed security findings", () => {
    const cases: Array<{ path: string; line: string; expected: string[] }> = [
      { path: "src/auth.ts", line: 'const API_TOKEN = "test-token-value-123";', expected: ["Hard-coded secret"] },
      { path: "src/template.ts", line: "eval(userInput);", expected: ["Use of eval()"] },
      { path: "src/users.ts", line: 'db.query(`SELECT * FROM users WHERE id = ${id}`);', expected: ["SQL built via string interpolation"] },
      { path: "src/auth.ts", line: "const token = process.env.API_TOKEN;", expected: [] },
      { path: "src/labels.ts", line: 'const label = "password reset";', expected: [] },
    ];
    let truePositives = 0;
    let falsePositives = 0;
    let falseNegatives = 0;

    for (const fixture of cases) {
      const findings = heuristicReview([addedFile(fixture.path, fixture.line)]).findings
        .filter((finding) => finding.category === "security");
      const found = new Set(findings.map((finding) => finding.title));
      const expected = new Set(fixture.expected);
      for (const title of found) {
        if (expected.has(title)) truePositives++;
        else falsePositives++;
      }
      for (const title of expected) if (!found.has(title)) falseNegatives++;
    }

    const precision = truePositives / (truePositives + falsePositives);
    const recall = truePositives / (truePositives + falseNegatives);
    expect({ precision, recall, falsePositives, falseNegatives }).toEqual({
      precision: 1,
      recall: 1,
      falsePositives: 0,
      falseNegatives: 0,
    });
  });

  it("measures triage label precision and recall on mixed issue examples", () => {
    const cases = [
      { title: "Auth bypass after injection", description: "A broken session check", expected: ["security", "bug"] },
      { title: "Search latency is slow", description: "Requests hit a timeout under load", expected: ["bug", "performance"] },
      { title: "Add support for webhooks", description: "New event delivery feature", expected: ["feature"] },
      { title: "Question about the settings page", description: "Where is this option?", expected: [] },
      { title: "Example leaked secret in documentation", description: "Clarify the docs example", expected: ["security", "documentation"] },
    ];
    let truePositives = 0;
    let falsePositives = 0;
    let falseNegatives = 0;

    for (const fixture of cases) {
      const found = new Set(triageLabels(fixture.title, fixture.description));
      const expected = new Set(fixture.expected);
      for (const label of found) {
        if (expected.has(label)) truePositives++;
        else falsePositives++;
      }
      for (const label of expected) if (!found.has(label)) falseNegatives++;
    }

    const precision = truePositives / (truePositives + falsePositives);
    const recall = truePositives / (truePositives + falseNegatives);
    expect({ precision, recall, falsePositives, falseNegatives }).toEqual({
      precision: 1,
      recall: 1,
      falsePositives: 0,
      falseNegatives: 0,
    });
  });

  it("retrieves relevant code and cites only strong, traceable evidence", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    const question = "where do we check whether a session token expired before authorizing a request";
    const vector = embedLocal(question, null);
    const chunks = [
      chunk({ path: "src/auth/session.ts", lineStart: 10, lineEnd: 12, symbol: "validateSessionToken", content: "export function validateSessionToken(token: SessionToken, now: number) { return token.expiresAt > now; }" }),
      chunk({ path: "src/auth/refresh.ts", lineStart: 20, lineEnd: 22, symbol: "refreshAccessToken", content: "export function refreshAccessToken(refreshToken: string) { return issueAccessToken(refreshToken); }" }),
      chunk({ path: "src/jobs/retry.ts", lineStart: 4, lineEnd: 5, symbol: "retryJob", content: "export function retryJob(attempt: number) { return Math.min(attempt * 2, 60); }" }),
      chunk({ path: "src/db/users.ts", lineStart: 30, lineEnd: 32, symbol: "findUserByEmail", content: "export async function findUserByEmail(email: string) { return db.query.users.findFirst({ where: eq(users.email, email) }); }" }),
    ];
    const ranked = rankChunksByVector(vector, chunks, chunks.length);
    const expectedEvidence = new Set(["src/auth/session.ts", "src/auth/refresh.ts"]);
    const topThree = ranked.slice(0, 3);
    const retrievedRelevant = topThree.filter((item) => expectedEvidence.has(item.path)).length;
    const recallAtThree = retrievedRelevant / expectedEvidence.size;
    expect(topThree[0]?.path).toBe("src/auth/session.ts");
    expect(recallAtThree).toBe(1);

    const answer = await answerQuestion(question, chunks, vector);
    expect(answer.mode).toBe("heuristic");
    const citations = answer.citations;
    const cited = new Set(citations.map((item) => item.path));
    const citationPrecision = citations.filter((citation) => expectedEvidence.has(citation.path)).length / citations.length;
    const citationRecall = [...expectedEvidence].filter((path) => cited.has(path)).length / expectedEvidence.size;
    const traceable = citations.every((citation) => {
      const source = chunks.find((item) => item.path === citation.path);
      return source !== undefined && source.lineStart === citation.lineStart
        && source.lineEnd === citation.lineEnd && source.content.includes(citation.snippet);
    });
    expect({ citationPrecision, citationRecall, traceable }).toEqual({
      citationPrecision: 1,
      citationRecall: 1,
      traceable: true,
    });
  });

  it("reports heuristic mode when a configured AI key is not used", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "configured-but-not-called");
    expect(heuristicReview([addedFile("src/example.ts", "const value = 1;")]).mode).toBe("heuristic");

    const emptyAnswer = await answerQuestion("where is auth handled", []);
    expect(emptyAnswer.mode).toBe("heuristic");
    expect(emptyAnswer.citations).toEqual([]);
  });

  it("does not fabricate citations when every indexed chunk is weakly related", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    const question = "where do we check whether a session token expired before authorizing a request";
    const unrelated = chunk({
      path: "src/db/users.ts",
      lineStart: 30,
      lineEnd: 32,
      symbol: "findUserByEmail",
      content: "export async function findUserByEmail(email: string) { return db.query.users.findFirst({ where: eq(users.email, email) }); }",
    });
    const answer = await answerQuestion(question, [unrelated], embedLocal(question, null));
    expect(answer.answer).toContain("No relevant indexed code");
    expect(answer.citations).toEqual([]);
    expect(answer.confidence).toBe(0);
  });
});
