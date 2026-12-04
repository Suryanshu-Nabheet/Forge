"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { File, FileArchive, FileAudio, FileCode2, FileImage, FileJson2, FileText, FileVideo, Search } from "lucide-react";
import { fileTreeIconKind } from "@/components/repo-tree";

interface FileFinderProps {
  org: string;
  repo: string;
  branch: string;
}

type SearchState = "idle" | "loading" | "ready" | "error";

export function FileFinder({ org, repo, branch }: FileFinderProps) {
  const router = useRouter();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const dialogRef = useRef<HTMLElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [paths, setPaths] = useState<string[]>([]);
  const [truncated, setTruncated] = useState(false);
  const [state, setState] = useState<SearchState>("idle");
  const [activeIndex, setActiveIndex] = useState(0);

  const close = () => {
    setOpen(false);
    setQuery("");
    setPaths([]);
    setState("idle");
    window.setTimeout(() => triggerRef.current?.focus(), 0);
  };

  const selectPath = (path: string) => {
    close();
    router.push(`/${org}/${repo}?ref=${encodeURIComponent(branch)}&path=${encodeURIComponent(path)}`);
  };

  useEffect(() => {
    if (open) {
      window.setTimeout(() => inputRef.current?.focus(), 0);
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (event.key.toLowerCase() !== "t" || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
      if (target?.closest("input, textarea, select, button, [contenteditable='true'], [role='textbox']")) return;
      event.preventDefault();
      setOpen(true);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open]);

  useEffect(() => {
    if (!open || !query.trim()) {
      setPaths([]);
      setTruncated(false);
      setState("idle");
      setActiveIndex(0);
      return;
    }

    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      setState("loading");
      setPaths([]);
      try {
        const params = new URLSearchParams({ q: query.trim(), ref: branch });
        const response = await fetch(`/api/${encodeURIComponent(org)}/${encodeURIComponent(repo)}/files?${params}`, {
          signal: controller.signal,
        });
        const data = await response.json() as { paths?: string[]; truncated?: boolean };
        if (!response.ok) throw new Error("File search failed");
        setPaths(data.paths ?? []);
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
  }, [branch, open, org, query, repo]);

  const onInputKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown" && paths.length > 0) {
      event.preventDefault();
      setActiveIndex((index) => (index + 1) % paths.length);
    } else if (event.key === "ArrowUp" && paths.length > 0) {
      event.preventDefault();
      setActiveIndex((index) => (index - 1 + paths.length) % paths.length);
    } else if (event.key === "Enter" && paths[activeIndex]) {
      event.preventDefault();
      selectPath(paths[activeIndex]!);
    }
  };

  const onDialogKeyDown = (event: React.KeyboardEvent<HTMLElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      close();
      return;
    }
    if (event.key !== "Tab") return;
    const focusable = [...(dialogRef.current?.querySelectorAll<HTMLElement>("input:not([disabled]), button:not([disabled])") ?? [])];
    const first = focusable[0];
    const last = focusable.at(-1);
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last?.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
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
        aria-expanded={open}
        onClick={() => setOpen(true)}
      >
        <Search size={14} aria-hidden="true" />
        <span>Find file</span>
        <kbd aria-hidden="true">T</kbd>
      </button>

      {open && (
        <div className="file-finder-overlay" onMouseDown={(event) => { if (event.target === event.currentTarget) close(); }}>
          <section ref={dialogRef} className="file-finder-dialog" role="dialog" aria-modal="true" aria-labelledby="file-finder-title" onKeyDown={onDialogKeyDown}>
            <h2 id="file-finder-title" className="sr-only">Find a file</h2>
            <div className="file-finder-search-row">
              <Search size={17} aria-hidden="true" />
              <input
                ref={inputRef}
                type="search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={onInputKeyDown}
                placeholder="Search files by name…"
                aria-label="Search repository files"
                aria-controls="file-finder-results"
                aria-activedescendant={paths.length > 0 ? `file-finder-option-${activeIndex}` : undefined}
                autoComplete="off"
                spellCheck={false}
              />
              <button type="button" className="file-finder-escape" onClick={close} aria-label="Close file search">Esc</button>
            </div>

            <div id="file-finder-results" className="file-finder-results" role="listbox" aria-label="Matching files" aria-busy={state === "loading"}>
              {!query.trim() && <p className="file-finder-hint">Type a file or folder name. Press ↑ or ↓ to move, then Enter to open.</p>}
              {state === "loading" && <p className="file-finder-hint" role="status">Searching this branch…</p>}
              {state === "error" && <p className="file-finder-hint is-error" role="alert">Could not search files. Try again.</p>}
              {state === "ready" && paths.length === 0 && <p className="file-finder-hint" role="status">No files match “{query.trim()}”.</p>}
              {paths.map((path, index) => (
                <button
                  id={`file-finder-option-${index}`}
                  key={path}
                  type="button"
                  className={`file-finder-result${index === activeIndex ? " is-active" : ""}`}
                  role="option"
                  aria-selected={index === activeIndex}
                  onMouseEnter={() => setActiveIndex(index)}
                  onClick={() => selectPath(path)}
                >
                  {iconForPath(path)}
                  <span>{path}</span>
                </button>
              ))}
              {truncated && <p className="file-finder-hint">Showing the first {paths.length} matches. Add more letters to narrow the search.</p>}
            </div>
            <footer className="file-finder-footer"><span>Searching <code>{branch}</code></span><span><kbd>↑</kbd><kbd>↓</kbd> move <kbd>Enter</kbd> open</span></footer>
          </section>
        </div>
      )}
    </>
  );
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
