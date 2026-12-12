"use client";

import { useEffect, useState } from "react";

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
        aria-controls={`compare-${label}-options`}
        aria-label={`${label} branch`}
      />
      {open && (
        <div id={`compare-${label}-options`} className="absolute z-20 mt-1 max-h-56 min-w-full overflow-y-auto rounded border border-[var(--border)] bg-[var(--bg)] shadow-lg" role="listbox" aria-label={`${label} branches`} aria-busy={loading}>
          {loading && branches.length === 0 ? <p className="p-2 text-xs text-[var(--text-dim)]" role="status">Loading branches…</p>
            : error ? <p className="p-2 text-xs text-[var(--text-dim)]" role="alert">Could not load branches.</p>
              : branches.length === 0 ? <p className="p-2 text-xs text-[var(--text-dim)]" role="status">No matching branches.</p>
                : branches.map((branch) => (
                  <button key={branch} type="button" role="option" aria-selected={branch === value} className="block w-full truncate px-2 py-1.5 text-left text-xs hover:bg-[var(--bg-subtle)]" onMouseDown={(event) => event.preventDefault()} onClick={() => { onChange(branch); setOpen(false); }}>
                    {branch}
                  </button>
                ))}
        </div>
      )}
    </div>
  );
}
