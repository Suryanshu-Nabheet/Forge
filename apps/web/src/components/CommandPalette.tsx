"use client";

// ⌘K command palette — global fuzzy navigation.
// Scoring: subsequence match with bonuses for word-boundary starts,
// consecutive runs, and prefix hits (ripgrep-flavored fuzzy).

import { useEffect, useState, useRef, useCallback, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { useRouter } from "next/navigation";

interface Action {
  id: string;
  label: string;
  group: "Navigate" | "Create" | "Repository" | "Repos & pages";
  hint?: string;
  keywords?: string;
  run: () => void;
}

interface RepositoryChoice {
  orgSlug: string;
  name: string;
  description?: string | null;
}

/** Fuzzy subsequence score; 0 = no match. Higher is better. */
function fuzzyScore(needle: string, haystack: string): number {
  const n = needle.toLowerCase();
  const h = haystack.toLowerCase();
  if (!n) return 1;
  let score = 0;
  let hi = 0;
  let run = 0;
  for (const ch of n) {
    const found = h.indexOf(ch, hi);
    if (found === -1) return 0;
    // Word-boundary / start bonuses.
    if (found === 0 || /[\s/\-_./]/.test(h[found - 1] ?? "")) score += 8;
    // Consecutive-run bonus.
    if (found === hi && hi > 0) run += 1;
    else run = 0;
    score += 4 - Math.min(3, found - hi); // proximity
    score += run * 2;
    hi = found + 1;
  }
  return score;
}

export function CommandPalette({ repos }: { repos: RepositoryChoice[] }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [remoteRepos, setRemoteRepos] = useState<RepositoryChoice[]>([]);
  const [searchingRepos, setSearchingRepos] = useState(false);
  const [cursor, setCursor] = useState(0);
  const [showShortcuts, setShowShortcuts] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  const close = useCallback(() => setOpen(false), []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setOpen((v) => !v);
      } else if (e.key === "Escape") {
        setOpen(false);
      } else if (e.key === "/" && !isEditableTarget(e.target)) {
        // GitHub-style "/" focuses the palette for quick nav.
        e.preventDefault();
        setOpen(true);
      }
    };
    const onOpen = () => setOpen(true);
    window.addEventListener("keydown", onKey);
    window.addEventListener("forge:open-command-palette", onOpen);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("forge:open-command-palette", onOpen);
    };
  }, []);

  useEffect(() => {
    if (open) {
      previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setQuery("");
      setCursor(0);
      setShowShortcuts(false);
      const focusTimer = window.setTimeout(() => inputRef.current?.focus(), 0);
      return () => window.clearTimeout(focusTimer);
    }
    const previousFocus = previousFocusRef.current;
    if (previousFocus
      && previousFocus !== document.body
      && previousFocus !== document.documentElement
      && previousFocus.isConnected
      && previousFocus.getClientRects().length > 0) {
      previousFocus.focus();
    } else {
      document.querySelector<HTMLElement>('[aria-label="Open command palette"]')?.focus();
    }
    previousFocusRef.current = null;
  }, [open]);

  // Scroll the highlighted row into view.
  useEffect(() => {
    const el = listRef.current?.querySelector(`[data-idx="${cursor}"]`);
    el?.scrollIntoView({ block: "nearest" });
  }, [cursor]);

  useEffect(() => {
    const value = query.trim();
    setRemoteRepos([]);
    setSearchingRepos(false);
    if (!open) return;

    const controller = new AbortController();
    let active = true;
    const timer = window.setTimeout(async () => {
      setSearchingRepos(true);
      try {
        const endpoint = value
          ? "/api/repos?q=" + encodeURIComponent(value)
          : "/api/repos?recent=1";
        const response = await fetch(endpoint, { signal: controller.signal });
        if (!response.ok) {
          if (active) setRemoteRepos([]);
          return;
        }
        const payload = await response.json() as { repos?: RepositoryChoice[] };
        if (active) setRemoteRepos(Array.isArray(payload.repos) ? payload.repos : []);
      } catch {
        if (active && !controller.signal.aborted) setRemoteRepos([]);
      } finally {
        if (active) setSearchingRepos(false);
      }
    }, value ? 125 : 0);

    return () => {
      active = false;
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [open, query]);

  const candidateRepos = new Map<string, RepositoryChoice>();
  for (const repo of repos) candidateRepos.set(repo.orgSlug + "/" + repo.name, repo);
  for (const repo of remoteRepos) candidateRepos.set(repo.orgSlug + "/" + repo.name, repo);

  const actions: Action[] = [
    { id: "home", label: "Go to dashboard", group: "Navigate", hint: "/", run: () => router.push("/") },
    { id: "new", label: "Create new repository", group: "Create", hint: "/new", run: () => router.push("/new") },
    { id: "search", label: "Semantic & literal code search", group: "Navigate", hint: "/search", keywords: "grep regex", run: () => router.push("/search") },
    { id: "settings", label: "Settings — SSH keys, PATs, 2FA", group: "Navigate", hint: "/settings", run: () => router.push("/settings") },
    { id: "inbox", label: "Inbox — notifications & review queue", group: "Navigate", hint: "/notifications", keywords: "review requests", run: () => router.push("/notifications") },
    ...Array.from(candidateRepos.values()).flatMap((r) => {
      const slug = r.orgSlug + "/" + r.name;
      return [
        { id: "repo-" + slug, label: slug, group: "Repository" as const, hint: "code", keywords: "code " + (r.description ?? ""), run: () => router.push("/" + slug) },
        { id: "pr-" + slug, label: "Pull requests — " + slug, group: "Repository" as const, keywords: "pr", run: () => router.push("/" + slug + "/pulls") },
        { id: "is-" + slug, label: "Issues — " + slug, group: "Repository" as const, keywords: "intents", run: () => router.push("/" + slug + "/issues") },
        { id: "br-" + slug, label: "Branches — " + slug, group: "Repository" as const, run: () => router.push("/" + slug + "/branches") },
        { id: "rel-" + slug, label: "Releases — " + slug, group: "Repository" as const, run: () => router.push("/" + slug + "/releases") },
        { id: "ask-" + slug, label: "Ask AI — " + slug, group: "Repository" as const, run: () => router.push("/" + slug + "/ask") },
      ];
    }),
  ];

  const quickAccess = [
    ...actions.slice(0, 5),
    ...actions.filter((action) => action.id.startsWith("repo-")).slice(0, 3),
  ];
  const normalizedQuery = query.trim();
  const scored = normalizedQuery
    ? actions
        .map((a) => ({ a, s: Math.max(fuzzyScore(normalizedQuery, a.label), a.keywords ? fuzzyScore(normalizedQuery, a.keywords) : 0) }))
        .filter((x) => x.s > 0)
        .sort((x, y) => y.s - x.s)
        .slice(0, 30)
        .map((x) => x.a)
    : quickAccess;

  useEffect(() => {
    if (cursor >= scored.length) setCursor(Math.max(0, scored.length - 1));
  }, [cursor, scored.length]);

  // Group consecutive items by their group for section headers.
  const rows: Array<{ type: "header"; group: Action["group"] } | { type: "item"; action: Action; idx: number }> = [];
  let lastGroup: Action["group"] | null = null;
  let idx = 0;
  for (const a of scored) {
    if (a.group !== lastGroup) {
      rows.push({ type: "header", group: a.group });
      lastGroup = a.group;
    }
    rows.push({ type: "item", action: a, idx });
    idx++;
  }

  const onKey = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setCursor((c) => scored.length === 0 ? 0 : (c + 1) % scored.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setCursor((c) => scored.length === 0 ? 0 : (c - 1 + scored.length) % scored.length);
    } else if (e.key === "Home") {
      e.preventDefault();
      setCursor(0);
    } else if (e.key === "End") {
      e.preventDefault();
      setCursor(Math.max(0, scored.length - 1));
    } else if (e.key === "Enter") {
      e.preventDefault();
      const a = scored[cursor];
      if (a) { close(); a.run(); }
    }
  };

  const keepFocusInDialog = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "Tab") return;
    const focusable = Array.from(dialogRef.current?.querySelectorAll<HTMLElement>(
      'input:not([disabled]), button:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])',
    ) ?? []).filter((element) => !element.closest("[hidden]") && element.getClientRects().length > 0);
    if (!focusable.length) { e.preventDefault(); return; }
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    const active = document.activeElement;
    const activeIndex = focusable.indexOf(active as HTMLElement);
    if (e.shiftKey && activeIndex <= 0) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && activeIndex === 0 && focusable[1]) {
      // Search inputs can expose a browser-native clear control as the next
      // tab stop. Keep the documented palette order consistent across browsers.
      e.preventDefault();
      focusable[1].focus();
    } else if (!e.shiftKey && (activeIndex === focusable.length - 1 || activeIndex === -1)) {
      e.preventDefault();
      first.focus();
    }
  };

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto px-3 pt-[min(15vh,120px)] pb-8" style={{ background: "rgba(0,0,0,0.55)" }} onClick={close}>
      <div
        ref={dialogRef}
        className="command-palette-dialog card w-[560px] max-w-[92vw] overflow-hidden shadow-2xl"
        role="dialog"
        aria-modal="true"
        aria-labelledby="command-palette-title"
        onKeyDown={keepFocusInDialog}
        onClick={(e) => e.stopPropagation()}
      >
        <h2 id="command-palette-title" className="sr-only">Command palette</h2>
        <input
          ref={inputRef}
          type="search"
          role="combobox"
          aria-label="Search commands and repositories"
          aria-autocomplete="list"
          aria-expanded="true"
          aria-controls="command-results"
          aria-activedescendant={scored[cursor] ? `command-option-${cursor}` : undefined}
          className="w-full bg-transparent border-0 outline-none px-4 py-3 text-[14px] border-b"
          placeholder="Jump to… (repos, issues, pulls, releases, ask)"
          value={query}
          onChange={(e) => { setQuery(e.target.value); setCursor(0); }}
          onKeyDown={onKey}
        />
        <div id="command-results" role="listbox" aria-label="Command results" className="max-h-[340px] overflow-y-auto" ref={listRef} hidden={showShortcuts}>
          {scored.length === 0 && <div role="status" className="px-4 py-6 text-center text-[13px] text-[var(--text-dim)]">{searchingRepos ? "Searching repositories…" : "No matches"}</div>}
          {rows.map((row, i) =>
            row.type === "header" ? (
              <div key={`h-${i}`} role="presentation" className="px-4 pt-2.5 pb-1 text-[10px] uppercase tracking-wide text-[var(--text-faint)]">
                {row.group}
              </div>
            ) : (
              <div
                id={`command-option-${row.idx}`}
                role="option"
                aria-selected={row.idx === cursor}
                key={row.action.id}
                data-idx={row.idx}
                className={`w-full text-left px-4 py-2 text-[13px] flex items-center ${row.idx === cursor ? "bg-[var(--bg-hover)]" : ""}`}
                onMouseEnter={() => setCursor(row.idx)}
                onClick={() => { close(); row.action.run(); }}
              >
                <span className="flex-1">{row.action.label}</span>
                {row.action.hint && <span className="mono text-[10px] text-[var(--text-faint)]">{row.action.hint}</span>}
              </div>
            ),
          )}
        </div>
        <section id="command-shortcuts" role="region" aria-labelledby="command-shortcuts-title" className="max-h-[340px] overflow-y-auto px-4 py-3" hidden={!showShortcuts}>
          <h3 id="command-shortcuts-title" className="text-[13px] font-semibold">Keyboard shortcuts</h3>
          <p className="mt-1 text-[11px] text-[var(--text-faint)]">Shortcuts that open tools work when you are not typing in a field.</p>
          <dl className="mt-3 space-y-2 text-[12px]">
            <div className="flex items-center justify-between gap-3"><dt>Open command palette</dt><dd><kbd className="kbd">⌘ K</kbd> / <kbd className="kbd">Ctrl K</kbd></dd></div>
            <div className="flex items-center justify-between gap-3"><dt>Open command palette from page text</dt><dd><kbd className="kbd">/</kbd></dd></div>
            <div className="flex items-center justify-between gap-3"><dt>Find a file in a repository</dt><dd><kbd className="kbd">T</kbd></dd></div>
            <div className="flex items-center justify-between gap-3"><dt>Move through results</dt><dd><kbd className="kbd">↑</kbd> <kbd className="kbd">↓</kbd></dd></div>
            <div className="flex items-center justify-between gap-3"><dt>Jump to first or last result</dt><dd><kbd className="kbd">Home</kbd> <kbd className="kbd">End</kbd></dd></div>
            <div className="flex items-center justify-between gap-3"><dt>Open the selected result</dt><dd><kbd className="kbd">Enter</kbd></dd></div>
            <div className="flex items-center justify-between gap-3"><dt>Close an open palette, file finder, or branch menu</dt><dd><kbd className="kbd">Esc</kbd></dd></div>
            <div className="flex items-center justify-between gap-3"><dt>Submit a review comment</dt><dd><kbd className="kbd">⌘ Enter</kbd> / <kbd className="kbd">Ctrl Enter</kbd></dd></div>
          </dl>
        </section>
        <div className="command-palette-footer border-t px-4 py-1.5 text-[11px] text-[var(--text-faint)] flex gap-3 flex-wrap">
          <div className="flex gap-3 flex-wrap" aria-hidden="true">
            <span>↑↓ navigate</span><span>↵ select</span><span>esc close</span><span>/ opens</span>
          </div>
          <button
            type="button"
            className="command-palette-close underline underline-offset-2"
            aria-controls="command-shortcuts"
            aria-expanded={showShortcuts}
            onClick={() => setShowShortcuts((shown) => !shown)}
          >Keyboard shortcuts</button>
          <button type="button" className="command-palette-close" onClick={close}>Close</button>
        </div>
      </div>
    </div>
  );
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName);
}
