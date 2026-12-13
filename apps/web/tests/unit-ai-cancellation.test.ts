import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe("AI provider cancellation", () => {
  it("aborts an embeddings request when its caller cancels", async () => {
    vi.stubEnv("FORGE_EMBEDDINGS_URL", "https://embeddings.example.test/v1/embeddings");
    let providerSignal: AbortSignal | undefined;
    const fetchMock = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      providerSignal = init?.signal ?? undefined;
      if (!providerSignal) {
        reject(new Error("caller signal was not forwarded"));
        return;
      }
      providerSignal.addEventListener("abort", () => reject(providerSignal!.reason), { once: true });
    }));
    vi.stubGlobal("fetch", fetchMock);
    const { embedQuery } = await import("@forge/ai");
    const caller = new AbortController();
    const request = embedQuery("where is authentication handled?", { signal: caller.signal });

    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    caller.abort(new DOMException("client disconnected", "AbortError"));

    await expect(request).rejects.toMatchObject({ name: "AbortError" });
    expect(providerSignal?.aborted).toBe(true);
  });

  it("aborts Claude review and Q&A requests without falling back to heuristic work", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "test-key");
    const providerSignals: AbortSignal[] = [];
    const fetchMock = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      if (!signal) {
        reject(new Error("caller signal was not forwarded"));
        return;
      }
      providerSignals.push(signal);
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }));
    vi.stubGlobal("fetch", fetchMock);
    const { analyzeDiffForReview, answerQuestion } = await import("@forge/ai");

    const reviewCaller = new AbortController();
    const review = analyzeDiffForReview([], { signal: reviewCaller.signal });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    reviewCaller.abort(new DOMException("job cancelled", "AbortError"));
    await expect(review).rejects.toBeInstanceOf(Error);
    expect(providerSignals[0]?.aborted).toBe(true);

    const qaCaller = new AbortController();
    const qa = answerQuestion("where is auth?", [{
      path: "src/auth.ts",
      branch: "main",
      lineStart: 1,
      lineEnd: 2,
      symbol: "authenticate",
      kind: "symbol",
      content: "authenticate a session",
      embedding: [1, 0],
    }], [1, 0], { signal: qaCaller.signal });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    qaCaller.abort(new DOMException("client disconnected", "AbortError"));
    await expect(qa).rejects.toBeInstanceOf(Error);
    expect(providerSignals[1]?.aborted).toBe(true);
  });
});
