import React from "react";

export function RouteLoadingFallback() {
  return (
    <section className="space-y-4" role="status" aria-label="Loading repository content" aria-busy="true">
      <span className="sr-only">Loading repository content…</span>
      <div className="card p-5" aria-hidden="true">
        <div className="flex items-center gap-3">
          <div className="h-8 w-8 motion-safe:animate-pulse rounded-md bg-[var(--bg-hover)]" />
          <div className="flex-1 space-y-2">
            <div className="h-4 w-48 max-w-full motion-safe:animate-pulse rounded bg-[var(--bg-hover)]" />
            <div className="h-3 w-64 max-w-full motion-safe:animate-pulse rounded bg-[var(--bg-hover)]" />
          </div>
        </div>
      </div>
      <div className="card overflow-hidden" aria-hidden="true">
        {["w-2/3", "w-5/6", "w-1/2", "w-3/4"].map((width, index) => (
          <div key={index} className="flex items-center gap-4 border-b px-4 py-3 last:border-b-0">
            <div className="h-4 w-4 motion-safe:animate-pulse rounded bg-[var(--bg-hover)]" />
            <div className={`h-3 ${width} motion-safe:animate-pulse rounded bg-[var(--bg-hover)]`} />
          </div>
        ))}
      </div>
    </section>
  );
}

export function RouteErrorFallback({
  onRetry,
  onHome,
  eyebrow = "Page error",
  title = "This page could not be loaded",
  description = "Something went wrong while loading this page. Try again, or return to your dashboard.",
  homeLabel = "Back to dashboard",
}: {
  onRetry: () => void;
  onHome: () => void;
  eyebrow?: string;
  title?: string;
  description?: string;
  homeLabel?: string;
}) {
  return (
    <section className="card mx-auto max-w-[720px] p-6 sm:p-8" role="alert" aria-labelledby="route-error-title">
      <p className="text-xs font-semibold uppercase tracking-wide text-[var(--red)]">{eyebrow}</p>
      <h1 id="route-error-title" tabIndex={-1} className="mt-2 text-xl font-semibold">{title}</h1>
      <p className="mt-2 max-w-prose text-sm text-[var(--text-dim)]">{description}</p>
      <div className="mt-5 flex flex-wrap gap-2">
        <button type="button" className="btn btn-primary" onClick={onRetry}>Try again</button>
        <button type="button" className="btn" onClick={onHome}>{homeLabel}</button>
      </div>
    </section>
  );
}
