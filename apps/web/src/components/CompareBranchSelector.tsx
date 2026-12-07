"use client";

import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";

interface CompareBranchSelectorProps {
  org: string;
  repo: string;
  branches: string[];
  base: string;
  head: string;
}

export function CompareBranchSelector({ org, repo, branches, base, head }: CompareBranchSelectorProps) {
  const router = useRouter();
  const [selectedBase, setSelectedBase] = useState(base);
  const [selectedHead, setSelectedHead] = useState(head);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const query = new URLSearchParams({ base: selectedBase, head: selectedHead });
    const destination = `/${org}/${repo}/compare?${query.toString()}`;
    router.push(destination);
    window.dispatchEvent(new CustomEvent("forge:repo-navigation-started", { detail: { org, repo, href: destination } }));
  }

  return (
    <form action={`/${org}/${repo}/compare`} method="get" onSubmit={submit} className="flex min-w-0 flex-wrap items-end gap-3">
      <div>
        <label htmlFor="compare-base" className="text-[12px] text-[var(--text-dim)] block mb-1">base</label>
        <select id="compare-base" name="base" value={selectedBase} onChange={(event) => setSelectedBase(event.target.value)} className="input text-xs" style={{ width: "auto" }}>
          {branches.map((branch) => <option key={branch} value={branch}>{branch}</option>)}
        </select>
      </div>
      <span className="pb-2 text-[var(--text-faint)]">…</span>
      <div>
        <label htmlFor="compare-head" className="text-[12px] text-[var(--text-dim)] block mb-1">compare</label>
        <select id="compare-head" name="head" value={selectedHead} onChange={(event) => setSelectedHead(event.target.value)} className="input text-xs" style={{ width: "auto" }}>
          {branches.map((branch) => <option key={branch} value={branch}>{branch}</option>)}
        </select>
      </div>
      <button className="btn btn-primary text-xs" type="submit">Compare</button>
    </form>
  );
}
