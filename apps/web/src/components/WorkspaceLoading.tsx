export function WorkspaceLoading() {
  return (
    <section
      className="space-y-4"
      role="status"
      aria-label="Loading page"
      aria-live="polite"
      aria-busy="true"
    >
      <span className="sr-only">Loading page…</span>
      <div className="card p-5" aria-hidden="true">
        <div className="h-5 w-40 motion-safe:animate-pulse rounded bg-[var(--bg-hover)]" />
        <div className="mt-3 h-3 w-72 max-w-full motion-safe:animate-pulse rounded bg-[var(--bg-hover)]" />
      </div>
      <div className="card overflow-hidden" aria-hidden="true">
        {["w-2/3", "w-5/6", "w-1/2", "w-3/4", "w-3/5"].map((width, index) => (
          <div key={index} className="flex items-center gap-4 border-b px-4 py-4 last:border-b-0">
            <div className="h-4 w-4 motion-safe:animate-pulse rounded bg-[var(--bg-hover)]" />
            <div className={`h-3 ${width} motion-safe:animate-pulse rounded bg-[var(--bg-hover)]`} />
          </div>
        ))}
      </div>
    </section>
  );
}
