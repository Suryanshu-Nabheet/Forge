"use client";

import { useEffect } from "react";
import Link from "next/link";
import { ArrowLeft, Search } from "lucide-react";

export default function NotFound() {
  useEffect(() => {
    document.getElementById("not-found-title")?.focus();
  }, []);

  return (
    <section className="card mx-auto max-w-[720px] p-6 sm:p-8" aria-labelledby="not-found-title">
      <p className="text-xs font-semibold uppercase tracking-wide text-[var(--text-faint)]">404 · Not found</p>
      <h1 id="not-found-title" tabIndex={-1} className="mt-2 text-xl font-semibold">Page not found</h1>
      <p className="mt-2 max-w-prose text-sm text-[var(--text-dim)]">
        The address may be wrong, or this page may no longer be available. Return to Forge or search for a repository.
      </p>
      <nav aria-label="Page recovery options" className="mt-5 flex flex-wrap gap-2">
        <Link href="/" className="btn btn-primary"><ArrowLeft size={14} aria-hidden="true" />Back to Forge</Link>
        <Link href="/search" className="btn"><Search size={14} aria-hidden="true" />Search Forge</Link>
      </nav>
    </section>
  );
}
