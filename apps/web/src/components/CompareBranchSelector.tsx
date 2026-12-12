"use client";

import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { BranchSearchField } from "@/components/BranchSearchField";

interface CompareBranchSelectorProps {
  org: string;
  repo: string;
  base: string;
  head: string;
}

export function CompareBranchSelector({ org, repo, base, head }: CompareBranchSelectorProps) {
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
        <BranchSearchField org={org} repo={repo} label="base" value={selectedBase} onChange={setSelectedBase} />
      </div>
      <span className="pb-2 text-[var(--text-faint)]">…</span>
      <div>
        <BranchSearchField org={org} repo={repo} label="compare" value={selectedHead} onChange={setSelectedHead} />
      </div>
      <button className="btn btn-primary text-xs" type="submit">Compare</button>
    </form>
  );
}
