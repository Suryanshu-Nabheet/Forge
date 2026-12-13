"use client";

import { useEffect, useRef, useState, type KeyboardEvent } from "react";

interface BranchPageResponse {
  branches: string[];
}

interface BranchSearchFieldProps {
  org: string;
  repo: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  hideLabel?: boolean;
}

export function BranchSearchField({ org, repo, label, value, onChange, hideLabel = false }: BranchSearchFieldProps) {
  const [open, setOpen] = useState(false);
  const [branches, setBranches] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const optionRefs = useRef<Array<HTMLDivElement | null>>([]);
  const optionsId = `compare-${label}-options`;

  useEffect(() => {
    setActiveIndex(-1);
  }, [org, repo, value]);

  useEffect(() => {
    if (activeIndex >= 0) optionRefs.current[activeIndex]?.scrollIntoView({ block: "nearest" });
  }, [activeIndex]);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      setLoading(true);
      setError(false);
      const query = new URLSearchParams({ limit: "50", q: value });
      void fetch(`/api/${encodeURIComponent(org)}/${encodeURIComponent(repo)}/branches?${query}`, {
        cache: "no-store",
        signal: controller.signal,
      }).then(async (response) => {
        if (!response.ok) throw new Error("Branch search failed");
        const page = await response.json() as BranchPageResponse;
        setBranches(page.branches);
      }).catch((cause: unknown) => {
        if (cause instanceof DOMException && cause.name === "AbortError") return;
        setBranches([]);
        setError(true);
      }).finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    }, 120);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [open, org, repo, value]);

  function selectBranch(branch: string): void {
    onChange(branch);
    setOpen(false);
    setActiveIndex(-1);
  }

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!open) {
        setOpen(true);
        setActiveIndex(branches.length === 0 ? -1 : event.key === "ArrowDown" ? 0 : branches.length - 1);
        return;
      }
      if (branches.length === 0) return;
      setActiveIndex((current) => current < 0
        ? event.key === "ArrowDown" ? 0 : branches.length - 1
        : (current + (event.key === "ArrowDown" ? 1 : -1) + branches.length) % branches.length);
      return;
    }
    if (event.key === "Home" || event.key === "End") {
      if (!open || branches.length === 0) return;
      event.preventDefault();
      setActiveIndex(event.key === "Home" ? 0 : branches.length - 1);
      return;
    }
    if (event.key === "Enter" && open) {
      event.preventDefault();
      if (activeIndex >= 0 && activeIndex < branches.length) selectBranch(branches[activeIndex]!);
      return;
    }
    if (event.key === "Escape" && open) {
      event.preventDefault();
      setOpen(false);
      setActiveIndex(-1);
    }
  }

  return (
    <div className="relative">
      <label htmlFor={`compare-${label}`} className={hideLabel ? "sr-only" : "text-[12px] text-[var(--text-dim)] block mb-1"}>{label}</label>
      <input
        id={`compare-${label}`}
        className="input text-xs"
        value={value}
        onChange={(event) => onChange(event.target.value)}
        onFocus={() => setOpen(true)}
        onBlur={() => window.setTimeout(() => setOpen(false), 120)}
        autoComplete="off"
        spellCheck={false}
        role="combobox"
        aria-expanded={open}
        aria-controls={optionsId}
        aria-activedescendant={activeIndex >= 0 && activeIndex < branches.length ? `${optionsId}-option-${activeIndex}` : undefined}
        aria-autocomplete="list"
        aria-haspopup="listbox"
        aria-label={`${label} branch`}
        onKeyDown={handleKeyDown}
      />
      {open && (
        <div id={optionsId} className="absolute z-20 mt-1 max-h-56 min-w-full overflow-y-auto rounded border border-[var(--border)] bg-[var(--bg)] shadow-lg" role="listbox" aria-label={`${label} branches`} aria-busy={loading}>
          {loading && branches.length === 0 ? <p className="p-2 text-xs text-[var(--text-dim)]" role="status">Loading branches…</p>
            : error ? <p className="p-2 text-xs text-[var(--text-dim)]" role="alert">Could not load branches.</p>
              : branches.length === 0 ? <p className="p-2 text-xs text-[var(--text-dim)]" role="status">No matching branches.</p>
                : branches.map((branch, index) => (
                  <div
                    key={branch}
                    id={`${optionsId}-option-${index}`}
                    ref={(element) => { optionRefs.current[index] = element; }}
                    role="option"
                    aria-selected={branch === value}
                    className={`block w-full truncate px-2 py-1.5 text-left text-xs ${activeIndex === index ? "bg-[var(--bg-subtle)]" : "hover:bg-[var(--bg-subtle)]"}`}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => selectBranch(branch)}
                  >
                    {branch}
                  </div>
                ))}
        </div>
      )}
    </div>
  );
}
