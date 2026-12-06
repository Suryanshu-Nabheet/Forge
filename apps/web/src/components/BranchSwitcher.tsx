"use client";

import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Check, ChevronDown, GitBranch, Search } from "lucide-react";

interface BranchSwitcherProps {
  org: string;
  repo: string;
  branch: string;
  branches: string[];
  path: string;
  destination?: string;
}

export function BranchSwitcher({ org, repo, branch, branches, path, destination }: BranchSwitcherProps) {
  const router = useRouter();
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const availableBranches = branches.length > 0 ? branches : [branch];
  const normalizedQuery = query.trim().toLocaleLowerCase();
  const matches = availableBranches.filter((candidate) => candidate.toLocaleLowerCase().includes(normalizedQuery));

  useEffect(() => {
    if (!open) return;
    const focusTimer = window.setTimeout(() => inputRef.current?.focus(), 0);
    const onOutsidePointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !rootRef.current?.contains(event.target)) {
        setOpen(false);
        setQuery("");
      }
    };
    const onEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      setOpen(false);
      setQuery("");
      triggerRef.current?.focus();
    };
    document.addEventListener("pointerdown", onOutsidePointerDown);
    window.addEventListener("keydown", onEscape);
    return () => {
      window.clearTimeout(focusTimer);
      document.removeEventListener("pointerdown", onOutsidePointerDown);
      window.removeEventListener("keydown", onEscape);
    };
  }, [open]);

  useEffect(() => setActiveIndex(0), [query]);

  useEffect(() => {
    setOpen(false);
    setQuery("");
  }, [branch]);

  const close = () => {
    setOpen(false);
    setQuery("");
  };

  const selectBranch = (selected: string) => {
    if (selected === branch) {
      close();
      return;
    }
    const index = matches.indexOf(selected);
    document.getElementById(`branch-switcher-option-${index}`)?.click();
  };

  const target = destination ?? `/${encodeURIComponent(org)}/${encodeURIComponent(repo)}`;
  const hrefForBranch = (selected: string) => {
    const params = new URLSearchParams({ ref: selected });
    if (path) params.set("path", path);
    return `${target}?${params.toString()}`;
  };

  const onSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown" && matches.length > 0) {
      event.preventDefault();
      setActiveIndex((index) => (index + 1) % matches.length);
    } else if (event.key === "ArrowUp" && matches.length > 0) {
      event.preventDefault();
      setActiveIndex((index) => (index - 1 + matches.length) % matches.length);
    } else if (event.key === "Enter" && matches[activeIndex]) {
      event.preventDefault();
      selectBranch(matches[activeIndex]!);
    }
  };

  return (
    <div className="branch-switcher" ref={rootRef}>
      <button
        ref={triggerRef}
        type="button"
        className="btn branch-switcher-trigger"
        aria-label={`Select branch, current ${branch}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <GitBranch size={14} aria-hidden="true" />
        <span title={branch}>{branch}</span>
        <ChevronDown size={14} aria-hidden="true" />
      </button>

      {open && (
        <div className="branch-switcher-popover" role="dialog" aria-label="Select a branch">
          <div className="branch-switcher-search-row">
            <Search size={15} aria-hidden="true" />
            <input
              ref={inputRef}
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={onSearchKeyDown}
              placeholder="Find a branch…"
              aria-label="Search branches"
              aria-controls="branch-switcher-options"
              aria-activedescendant={matches.length > 0 ? `branch-switcher-option-${activeIndex}` : undefined}
              autoComplete="off"
              spellCheck={false}
            />
          </div>
          <div id="branch-switcher-options" className="branch-switcher-options" role="listbox" aria-label="Branches">
            {matches.length === 0 ? (
              <p className="branch-switcher-empty" role="status">No branches match “{query.trim()}”.</p>
            ) : matches.map((candidate, index) => (
              <Link
                id={`branch-switcher-option-${index}`}
                key={candidate}
                href={hrefForBranch(candidate)}
                scroll={false}
                prefetch={false}
                role="option"
                aria-selected={candidate === branch}
                className={`branch-switcher-option${index === activeIndex ? " is-active" : ""}`}
                onMouseEnter={() => setActiveIndex(index)}
                onClick={(event) => {
                  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                  event.preventDefault();
                  if (candidate === branch) {
                    close();
                    return;
                  }
                  const destination = hrefForBranch(candidate);
                  router.push(destination, { scroll: false });
                  window.dispatchEvent(new CustomEvent("forge:repo-navigation-started", { detail: { org, repo, href: destination } }));
                }}
              >
                <GitBranch size={14} aria-hidden="true" />
                <span>{candidate}</span>
                {candidate === branch && <Check size={14} aria-label="Current branch" />}
              </Link>
            ))}
          </div>
          <div className="branch-switcher-footer">
            <span>{availableBranches.length} {availableBranches.length === 1 ? "branch" : "branches"}</span>
            <kbd>↑</kbd><kbd>↓</kbd><span>move</span><kbd>Enter</kbd><span>switch</span>
          </div>
        </div>
      )}
    </div>
  );
}
