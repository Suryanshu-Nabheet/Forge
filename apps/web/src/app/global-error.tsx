"use client";

import { useEffect } from "react";
import Link from "next/link";

export default function GlobalError({
  error,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    console.error("[app] root layout failed", error.digest ?? "unhandled error");
    document.getElementById("root-error-title")?.focus();
  }, [error]);

  return (
    <html lang="en">
      <body>
        <main className="min-h-screen grid place-items-center px-4 py-10">
          <section className="card w-full max-w-[720px] p-6 sm:p-8" role="alert" aria-labelledby="root-error-title">
            <p className="text-xs font-semibold uppercase tracking-wide text-[var(--red)]">Application error</p>
            <h1 id="root-error-title" tabIndex={-1} className="mt-2 text-xl font-semibold">Forge could not start this page</h1>
            <p className="mt-2 max-w-prose text-sm text-[var(--text-dim)]">
              A problem interrupted the application shell. Try loading it again or return to Forge.
            </p>
            <div className="mt-5 flex flex-wrap gap-2">
              <button type="button" className="btn btn-primary" onClick={() => window.location.reload()}>Try again</button>
              <Link className="btn" href="/">Back to Forge</Link>
            </div>
          </section>
        </main>
      </body>
    </html>
  );
}
