"use client";

import { useEffect, useRef, useState } from "react";
import { ArrowRight, Code2, Search, Sparkles } from "lucide-react";
import { groupSearchHits, type GroupedSearchHit, type SearchHit } from "@/server/search-results";

interface GrepMatch {
  path: string;
  line: number;
  content: string;
}

type Mode = "semantic" | "literal";
type IndexWarning = { repo: string; branch: string };

export default function SearchPage() {
  const [q, setQ] = useState("");
  const [mode, setMode] = useState<Mode>("semantic");
  const [isRegex, setIsRegex] = useState(false);
  const [results, setResults] = useState<GroupedSearchHit[] | null>(null);
  const [indexWarnings, setIndexWarnings] = useState<IndexWarning[]>([]);
  const [staleIndexCount, setStaleIndexCount] = useState(0);
  const [retrievalInfo, setRetrievalInfo] = useState<string | null>(null);
  const [matches, setMatches] = useState<GrepMatch[] | null>(null);
  const [matchRepo, setMatchRepo] = useState<string | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const searchSequence = useRef(0);
  const activeSearch = useRef<AbortController | null>(null);

  useEffect(() => () => {
    searchSequence.current++;
    activeSearch.current?.abort();
  }, []);

  function invalidateSearch() {
    searchSequence.current++;
    activeSearch.current?.abort();
    activeSearch.current = null;
    setBusy(false);
    setError(null);
    setResults(null);
    setIndexWarnings([]);
    setStaleIndexCount(0);
    setRetrievalInfo(null);
    setMatches(null);
    setMatchRepo(null);
    setTruncated(false);
  }

  function updateQuery(nextQuery: string) {
    if (nextQuery === q) return;
    invalidateSearch();
    setQ(nextQuery);
  }

  async function run() {
    if (!q.trim()) return;
    const query = q;
    const searchMode = mode;
    const regex = isRegex;
    const requestId = ++searchSequence.current;
    activeSearch.current?.abort();
    const controller = new AbortController();
    activeSearch.current = controller;
    setBusy(true);
    setError(null);
    try {
      if (searchMode === "semantic") {
        const res = await fetch("/api/search", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ q: query }),
          signal: controller.signal,
        });
        const data = (await res.json().catch(() => ({}))) as {
          results?: SearchHit[];
          indexesNeedingRebuild?: IndexWarning[];
          staleIndexCount?: number;
          mode?: string;
          embeddingModel?: string;
          scanned?: number;
          error?: string;
        };
        if (!res.ok) throw new Error(data.error ?? `failed (${res.status})`);
        if (searchSequence.current !== requestId) return;
        setResults(groupSearchHits(data.results ?? []));
        setIndexWarnings(data.indexesNeedingRebuild ?? []);
        setStaleIndexCount(data.staleIndexCount ?? 0);
        setRetrievalInfo(`${data.mode === "semantic" ? "Semantic" : "Search"} · ${data.embeddingModel ?? "model unknown"} · ${data.scanned ?? 0} candidates`);
        setMatches(null);
      } else {
        // Literal/regex search runs across the repos in the palette scope;
        // the repo picker is org/repo, empty = all visible repos the
        // backend greps. Scoped per-repo endpoint lives at
        // /api/<org>/<repo>/grep.
        const res = await fetch("/api/search", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ q: query, mode: "literal", regex }),
          signal: controller.signal,
        });
        const data = (await res.json().catch(() => ({}))) as {
          matches?: GrepMatch[];
          repo?: string;
          truncated?: boolean;
          error?: string;
        };
        if (!res.ok) throw new Error(data.error ?? `failed (${res.status})`);
        if (searchSequence.current !== requestId) return;
        setMatches(data.matches ?? []);
        setIndexWarnings([]);
        setStaleIndexCount(0);
        setRetrievalInfo(`Literal${isRegex ? " regex" : " text"} search`);
        setMatchRepo(data.repo ?? null);
        setTruncated(Boolean(data.truncated));
        setResults(null);
      }
    } catch (e) {
      if (searchSequence.current === requestId && !controller.signal.aborted) {
        setError(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (searchSequence.current === requestId) {
        if (activeSearch.current === controller) activeSearch.current = null;
        setBusy(false);
      }
    }
  }

  return (
    <div className="search-page">
      <header className="search-hero">
        <span className="search-hero-icon"><Search size={21} aria-hidden="true" /></span>
        <span className="search-eyebrow">Find what you need</span>
        <h1>Search code</h1>
        <p>Search across repositories you can access. Describe behavior to find related code, or switch to literal search for exact matches.</p>
      </header>

      <section className="search-panel card" aria-label="Code search controls">
        <div className="search-panel-top">
          <div className="search-mode-copy">
            <span className="search-mode-icon"><Sparkles size={16} aria-hidden="true" /></span>
            <span><strong>{mode === "semantic" ? "Semantic search" : "Literal search"}</strong><small>{mode === "semantic" ? "Find code by describing what it does" : "Find exact text or use a regular expression"}</small></span>
          </div>
          <div className="search-mode-switch" aria-label="Search mode">
          <button
            type="button"
            className={`btn search-mode-button ${mode === "semantic" ? "is-selected" : ""}`}
            aria-pressed={mode === "semantic"}
            onClick={() => { if (mode !== "semantic") { invalidateSearch(); setMode("semantic"); } }}
          ><Sparkles size={14} aria-hidden="true" />Semantic</button>
          <button
            type="button"
            className={`btn search-mode-button ${mode === "literal" ? "is-selected" : ""}`}
            aria-pressed={mode === "literal"}
            onClick={() => { if (mode !== "literal") { invalidateSearch(); setMode("literal"); } }}
          ><Code2 size={14} aria-hidden="true" />Literal / regex</button>
          </div>
        </div>

        <form className="search-query-form" onSubmit={(event) => { event.preventDefault(); void run(); }}>
          <label className="sr-only" htmlFor="code-search-query">Search code</label>
          <div className="search-query-field">
            <Search size={17} aria-hidden="true" />
            <input
              id="code-search-query"
              className="search-query-input"
              value={q}
              onChange={(e) => updateQuery(e.target.value)}
              placeholder={mode === "semantic"
                ? "Describe behavior, for example: rate limiting logic"
                : isRegex ? "verifyTotp\\(|FORGE_SECRET" : "Exact text, error code, or function name"}
            />
            {q && <button type="button" className="search-clear" aria-label="Clear search" onClick={() => updateQuery("")}>Clear</button>}
          </div>
          <button className="btn btn-primary search-submit" type="submit" disabled={busy || !q.trim()}>
            <Search size={15} aria-hidden="true" />{busy ? "Searching…" : "Search"}
          </button>
        </form>
      {mode === "literal" && (
        <div className="search-options">
          <label className="search-regex-toggle">
            <input type="checkbox" checked={isRegex} onChange={(e) => {
              if (e.target.checked !== isRegex) { invalidateSearch(); setIsRegex(e.target.checked); }
            }} />
            <span>Use regular expression</span>
          </label>
          <span>Searches the current branch of the most recently updated repository.</span>
        </div>
      )}
      </section>

      {error && <div className="search-error" role="alert"><strong>Search couldn’t finish.</strong><span>{error}</span></div>}
      {retrievalInfo && <div className="search-retrieval" role="status"><span className="search-retrieval-dot" />{retrievalInfo}</div>}

      {results === null && matches === null && !error && !q.trim() && (
        <section className="search-start card" aria-label="Search tips">
          <div className="search-start-intro">
            <span className="search-start-icon"><Sparkles size={17} aria-hidden="true" /></span>
            <div><h2>Start with a question or a phrase</h2><p>{mode === "semantic" ? "Semantic search understands intent, so you can describe a task in your own words." : "Literal search finds exact strings. Turn on regex to match patterns across the current repository scope."}</p></div>
          </div>
          <div className="search-examples-label">Try a search</div>
          <div className="search-examples">
            {(mode === "semantic"
              ? ["rate limiting logic", "authentication failure handling", "webhook retries"]
              : ["verifyTotp", "FORGE_SECRET", "createSession"]
            ).map((example) => (
              <button type="button" key={example} className="search-example" onClick={() => updateQuery(example)}>
                {mode === "semantic" ? <Sparkles size={13} aria-hidden="true" /> : <Code2 size={13} aria-hidden="true" />}
                {example}<ArrowRight size={13} aria-hidden="true" />
              </button>
            ))}
          </div>
        </section>
      )}

      {mode === "semantic" && staleIndexCount > 0 && (
        <div className="card p-4 mb-4" role="status">
          <div className="text-[13px] font-medium">{staleIndexCount} default branch{staleIndexCount === 1 ? " needs" : "es need"} an index rebuild</div>
          <p className="text-xs text-[var(--text-dim)] mt-1 mb-2">Semantic search skips missing, outdated, and incompatible indexes.</p>
          <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
            {indexWarnings.map((item) => (
              <a key={`${item.repo}:${item.branch}`} href={`/${item.repo}/ask`} className="text-[var(--accent)] hover:underline">
                {item.repo} · {item.branch}
              </a>
            ))}
            {staleIndexCount > indexWarnings.length && <span className="text-[var(--text-faint)]">and {staleIndexCount - indexWarnings.length} more</span>}
          </div>
        </div>
      )}

      {results !== null && results.length === 0 && matches === null && (
        <div className="search-result-empty card">
          <span className="search-empty-icon"><Search size={20} aria-hidden="true" /></span>
          <h2>No matching code found</h2>
          <p>No indexed code matched. Rebuild any indexes listed above, try another phrasing, or switch to literal search.</p>
        </div>
      )}
      {matches !== null && matches.length === 0 && (
        <div className="search-result-empty card">
          <span className="search-empty-icon"><Search size={20} aria-hidden="true" /></span>
          <h2>No matches on the current branch</h2>
          <p>Check the pattern or spelling, then try another repository or search mode.</p>
        </div>
      )}

      <div className="space-y-3">
        {results?.map((r, i) => (
          <div key={i} className="card p-4">
            <div className="flex items-center gap-2 text-[13px] mb-1.5">
              <a href={`/${r.repo}`} className="text-[var(--accent)] mono">{r.repo}</a>
              <span className="text-[var(--text-faint)]">/</span>
              <span className="mono">{r.path}</span>
              <span className="mono text-xs text-[var(--text-faint)]">:{r.lineStart}–{r.lineEnd}</span>
              <span className="mono text-xs text-[var(--text-faint)] max-w-[220px] min-w-0 truncate" title={`Branches: ${r.branches.join(", ")}`}>
                {r.branches.join(", ")}
              </span>
              <span className="flex-1" />
              <span className="mono text-xs text-[var(--text-faint)]">score {r.score}</span>
            </div>
            {r.symbol && <div className="text-xs text-[var(--purple)] mb-1">◆ {r.symbol}</div>}
            <pre className="text-[12px] mono text-[var(--text-dim)] overflow-x-auto">{r.snippet}</pre>
          </div>
        ))}
        {matches?.map((m, i) => (
          <div key={i} className="card p-4">
            <div className="flex items-center gap-2 text-[13px] mb-1.5">
              <span className="mono">{m.path}</span>
              <span className="mono text-xs text-[var(--text-faint)]">:{m.line}</span>
              <span className="flex-1" />
              {matchRepo && <a href={`/${matchRepo}`} className="text-[var(--accent)] mono text-xs">{matchRepo}</a>}
            </div>
            <pre className="text-[12px] mono text-[var(--text-dim)] overflow-x-auto">{m.content}</pre>
          </div>
        ))}
      </div>
      {truncated && (
        <div className="mt-3 text-xs text-[var(--text-faint)]">Showing the first 200 matches — refine the pattern.</div>
      )}
    </div>
  );
}
