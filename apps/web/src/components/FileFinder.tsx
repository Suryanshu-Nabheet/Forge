"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { File, FileArchive, FileAudio, FileCode2, FileImage, FileJson2, FileText, FileVideo, Folder, Search } from "lucide-react";
import { fileTreeIconKind, sortTreeEntries } from "@/components/repo-tree";

interface FileFinderProps {
  org: string;
  repo: string;
  branch: string;
  path: string;
}

type SearchState = "idle" | "loading" | "ready" | "error";
type SearchEntry = { path: string; type: "blob" | "tree" };

export function FileFinder({ org, repo, branch, path }: FileFinderProps) {
  const router = useRouter();
  const routeKey = `${branch}\0${path}`;
  const previousRoute = useRef(routeKey);
  const openRoute = useRef<string | null>(null);
  const routeCloseTimer = useRef<number | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const dialogRef = useRef<HTMLElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [entries, setEntries] = useState<SearchEntry[]>([]);
  const [truncated, setTruncated] = useState(false);
  const [state, setState] = useState<SearchState>("idle");
  const [activeIndex, setActiveIndex] = useState(0);
  const isOpen = open && openRoute.current === routeKey;

  useEffect(() => {
    document.getElementById(`file-finder-option-${activeIndex}`)?.scrollIntoView({ block: "nearest" });
  }, [activeIndex]);

  const close = useCallback(() => {
    openRoute.current = null;
    if (routeCloseTimer.current !== null) window.clearTimeout(routeCloseTimer.current);
    routeCloseTimer.current = null;
    setOpen(false);
    setQuery("");
    setEntries([]);
    setState("idle");
    window.setTimeout(() => triggerRef.current?.focus(), 0);
  }, []);

  useEffect(() => {
    if (previousRoute.current === routeKey) return;
    previousRoute.current = routeKey;
    const focusKey = fileFinderFocusKey(org, repo);
    let shouldRestoreFocus = openRoute.current !== null;
    try {
      const pendingDestination = sessionStorage.getItem(focusKey);
      const currentDestination = `${window.location.pathname}${window.location.search}`;
      shouldRestoreFocus ||= pendingDestination === currentDestination;
      // Next can update usePathname/useSearchParams before the address bar.
      // Keep the intent until the destination commits; the progress listener
      // restores focus once it sees that URL, while user input elsewhere clears it.
    } catch {
      // Focus restoration is best effort when storage is unavailable.
    }
    if (!shouldRestoreFocus) return;
    openRoute.current = null;
    if (routeCloseTimer.current !== null) window.clearTimeout(routeCloseTimer.current);
    routeCloseTimer.current = window.setTimeout(() => {
      routeCloseTimer.current = null;
      setOpen(false);
      setQuery("");
      setEntries([]);
      setState("idle");
      setActiveIndex(0);
      try {
        const pendingDestination = sessionStorage.getItem(focusKey);
        // RepoNavigationProgress owns focus restoration after the browser URL
        // commits and keeps the intent armed for late, superseded RSC renders.
        if (pendingDestination) return;
        if (!focusFinderTrigger(triggerRef.current)) return;
      } catch {
        // Focus restoration is best effort when storage is unavailable.
        focusFinderTrigger(triggerRef.current);
      }
    }, 0);
  }, [org, repo, routeKey]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      window.dispatchEvent(new CustomEvent("forge:repo-route-rendered", {
        detail: { org, repo, branch, path },
      }));
    }, 0);
    return () => window.clearTimeout(timer);
  }, [branch, org, path, repo]);

  useEffect(() => () => {
    if (routeCloseTimer.current !== null) window.clearTimeout(routeCloseTimer.current);
  }, []);

  useEffect(() => {
    const key = fileFinderFocusKey(org, repo);
    const clearOnUserIntent = (event: Event) => {
      if ((event.target as HTMLElement | null)?.closest(".file-finder-dialog")) return;
      try {
        sessionStorage.removeItem(key);
      } catch {
        // Focus restoration is best effort when storage is unavailable.
      }
    };
    window.addEventListener("pointerdown", clearOnUserIntent, true);
    window.addEventListener("keydown", clearOnUserIntent, true);
    return () => {
      window.removeEventListener("pointerdown", clearOnUserIntent, true);
      window.removeEventListener("keydown", clearOnUserIntent, true);
    };
  }, [org, repo]);

  useEffect(() => {
    const key = fileFinderFocusKey(org, repo);
    const recoveryKey = `${key}:document-recovery`;
    const clearOnPageHide = () => {
      try {
        const destination = sessionStorage.getItem(key);
        // Preserve focus only when RepoNavigationProgress explicitly starts a
        // full-document recovery for this exact finder destination.
        if (!destination || sessionStorage.getItem(recoveryKey) !== destination) {
          sessionStorage.removeItem(key);
        }
        sessionStorage.removeItem(recoveryKey);
      } catch {
        // Focus restoration is best effort when storage is unavailable.
      }
    };
    window.addEventListener("pagehide", clearOnPageHide);
    return () => {
      window.removeEventListener("pagehide", clearOnPageHide);
      try {
        sessionStorage.removeItem(recoveryKey);
        const destination = sessionStorage.getItem(key);
        if (destination && new URL(destination, window.location.origin).pathname !== window.location.pathname) {
          sessionStorage.removeItem(key);
        }
      } catch {
        // Focus restoration is best effort when storage is unavailable.
      }
    };
  }, [org, repo]);

  const openFinder = () => {
    if (routeCloseTimer.current !== null) window.clearTimeout(routeCloseTimer.current);
    routeCloseTimer.current = null;
    openRoute.current = routeKey;
    setOpen(true);
  };

  const selectPath = (path: string) => {
    if (!entries.some((entry) => entry.path === path)) return;
    const destination = `/${org}/${repo}?ref=${encodeURIComponent(branch)}&path=${encodeURIComponent(path)}`;
    rememberFinderDestination(org, repo, destination);
    router.push(destination);
    window.dispatchEvent(new CustomEvent("forge:repo-navigation-started", { detail: { org, repo, href: destination } }));
  };

  useEffect(() => {
    if (isOpen) {
      window.setTimeout(() => inputRef.current?.focus(), 0);
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (event.key.toLowerCase() !== "t" || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
      if (target?.closest("input, textarea, select, button, [contenteditable='true'], [role='textbox']")) return;
      event.preventDefault();
      openRoute.current = routeKey;
      setOpen(true);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isOpen, routeKey]);

  useEffect(() => {
    if (!isOpen || !query.trim()) return;

    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      setState("loading");
      setEntries([]);
      try {
        const params = new URLSearchParams({ q: query.trim(), ref: branch });
        const response = await fetch(`/api/${encodeURIComponent(org)}/${encodeURIComponent(repo)}/files?${params}`, {
          signal: controller.signal,
        });
        const data = await response.json() as { paths?: string[]; directories?: string[]; truncated?: boolean };
        if (!response.ok) throw new Error("File search failed");
        setEntries(sortTreeEntries([
          ...(data.directories ?? []).map((path) => ({ path, type: "tree" as const })),
          ...(data.paths ?? []).map((path) => ({ path, type: "blob" as const })),
        ]));
        setTruncated(data.truncated === true);
        setActiveIndex(0);
        setState("ready");
      } catch (error) {
        if (error instanceof DOMException && error.name === "AbortError") return;
        setState("error");
      }
    }, 160);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [branch, isOpen, org, query, repo]);

  const onInputKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown" && entries.length > 0) {
      event.preventDefault();
      setActiveIndex((index) => (index + 1) % entries.length);
    } else if (event.key === "ArrowUp" && entries.length > 0) {
      event.preventDefault();
      setActiveIndex((index) => (index - 1 + entries.length) % entries.length);
    } else if (event.key === "Enter" && entries[activeIndex]) {
      event.preventDefault();
      selectPath(entries[activeIndex]!.path);
    }
  };

  const onDialogKeyDown = (event: React.KeyboardEvent<HTMLElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      close();
      return;
    }
    if (event.key !== "Tab") return;
    const focusable = [...(dialogRef.current?.querySelectorAll<HTMLElement>("input:not([disabled]), button:not([disabled])") ?? [])]
      .filter((element) => !element.closest("[hidden]") && element.getClientRects().length > 0);
    const first = focusable[0];
    const last = focusable.at(-1);
    const activeIndex = focusable.indexOf(document.activeElement as HTMLElement);
    if (event.shiftKey && activeIndex <= 0) {
      event.preventDefault();
      last?.focus();
    } else if (!event.shiftKey && (activeIndex === focusable.length - 1 || activeIndex === -1)) {
      event.preventDefault();
      first?.focus();
    }
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="btn code-file-search-trigger"
        aria-haspopup="dialog"
        aria-expanded={isOpen}
        onClick={openFinder}
      >
        <Search size={14} aria-hidden="true" />
        <span>Find file</span>
        <kbd aria-hidden="true">T</kbd>
      </button>

      {isOpen && (
        <div className="file-finder-overlay" onMouseDown={(event) => { if (event.target === event.currentTarget) close(); }}>
          <section ref={dialogRef} className="file-finder-dialog" role="dialog" aria-modal="true" aria-labelledby="file-finder-title" onKeyDown={onDialogKeyDown}>
            <h2 id="file-finder-title" className="sr-only">Find a file</h2>
            <div className="file-finder-search-row">
              <Search size={17} aria-hidden="true" />
              <input
                ref={inputRef}
                type="text"
                inputMode="search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={onInputKeyDown}
                placeholder="Search files and folders…"
                aria-label="Search repository files"
                role="combobox"
                aria-autocomplete="list"
                aria-expanded={query.trim().length > 0 && (state === "loading" || (state === "ready" && entries.length > 0))}
                aria-controls="file-finder-results"
                aria-activedescendant={entries.length > 0 ? `file-finder-option-${activeIndex}` : undefined}
                autoComplete="off"
                spellCheck={false}
              />
              <button type="button" className="file-finder-escape" onClick={close} aria-label="Close file search">Esc</button>
            </div>

            <div className="file-finder-results">
              {!query.trim() && <p className="file-finder-hint" role="status">Type a file or folder name. Press ↑ or ↓ to move, then Enter to open.</p>}
              {state === "loading" && <p className="file-finder-hint" role="status">Searching this branch…</p>}
              {state === "error" && <p className="file-finder-hint is-error" role="alert">Could not search files. Try again.</p>}
              {state === "ready" && entries.length === 0 && <p className="file-finder-hint" role="status">No files or folders match “{query.trim()}”.</p>}
              <div id="file-finder-results" role="listbox" aria-label="Matching files and folders" aria-busy={state === "loading"}>
                {entries.map((entry, index) => (
                  <Link
                    id={`file-finder-option-${index}`}
                    key={`${entry.type}:${entry.path}`}
                    href={`/${org}/${repo}?ref=${encodeURIComponent(branch)}&path=${encodeURIComponent(entry.path)}`}
                    prefetch={false}
                    className={`file-finder-result${index === activeIndex ? " is-active" : ""}`}
                    role="option"
                    aria-selected={index === activeIndex}
                    aria-label={`${entry.type === "tree" ? "Folder" : "File"} ${entry.path}`}
                    tabIndex={-1}
                    onClick={() => rememberFinderDestination(org, repo, `/${org}/${repo}?ref=${encodeURIComponent(branch)}&path=${encodeURIComponent(entry.path)}`)}
                    onMouseEnter={() => setActiveIndex(index)}
                  >
                    {entry.type === "tree" ? <Folder size={16} aria-hidden="true" className="tree-icon is-folder" /> : iconForPath(entry.path)}
                    <span>{entry.path}{entry.type === "tree" ? "/" : ""}</span>
                  </Link>
                ))}
              </div>
              {truncated && <p className="file-finder-hint">Showing the first {entries.length} matches. Add more letters to narrow the search.</p>}
            </div>
            <footer className="file-finder-footer"><span>Searching <code>{branch}</code></span><span><kbd>↑</kbd><kbd>↓</kbd> move <kbd>Enter</kbd> open</span></footer>
          </section>
        </div>
      )}
    </>
  );
}

function fileFinderFocusKey(org: string, repo: string): string {
  return `forge:file-finder-focus:${org}/${repo}`;
}

function rememberFinderDestination(org: string, repo: string, destination: string): void {
  try {
    sessionStorage.setItem(fileFinderFocusKey(org, repo), destination);
  } catch {
    // Route navigation still works when session storage is unavailable.
  }
}

function focusFinderTrigger(trigger: HTMLButtonElement | null): boolean {
  const candidates = [trigger, ...document.querySelectorAll<HTMLButtonElement>(".code-file-search-trigger")];
  const currentTrigger = candidates.find((candidate) => candidate?.isConnected
    && candidate.getClientRects().length > 0 && !candidate.closest("[hidden]"));
  if (!currentTrigger) return false;
  currentTrigger?.focus();
  return document.activeElement === currentTrigger;
}

function iconForPath(path: string) {
  const iconClass = "tree-icon";
  const kind = fileTreeIconKind(path);
  if (kind === "code") return <FileCode2 size={16} aria-hidden="true" className={`${iconClass} is-code`} />;
  if (kind === "config") return <FileJson2 size={16} aria-hidden="true" className={`${iconClass} is-config`} />;
  if (kind === "text") return <FileText size={16} aria-hidden="true" className={iconClass} />;
  if (kind === "image") return <FileImage size={16} aria-hidden="true" className={`${iconClass} is-image`} />;
  if (kind === "video") return <FileVideo size={16} aria-hidden="true" className={iconClass} />;
  if (kind === "audio") return <FileAudio size={16} aria-hidden="true" className={iconClass} />;
  if (kind === "archive") return <FileArchive size={16} aria-hidden="true" className={iconClass} />;
  return <File size={16} aria-hidden="true" className={iconClass} />;
}
