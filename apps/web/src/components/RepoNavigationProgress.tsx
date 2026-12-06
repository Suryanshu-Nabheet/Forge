"use client";

import { useEffect, useRef, useState } from "react";
import { usePathname, useSearchParams } from "next/navigation";

export function RepoNavigationProgress({ org, repo }: { org: string; repo: string }) {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const routeKey = `${pathname}?${searchParams.toString()}`;
  const previousRoute = useRef(routeKey);
  const [pending, setPending] = useState(false);

  useEffect(() => {
    if (previousRoute.current === routeKey) return;
    previousRoute.current = routeKey;
    setPending(false);
  }, [routeKey]);

  useEffect(() => {
    let timeout: number | undefined;
    let scheduledStart: number | undefined;
    const start = () => {
      setPending(true);
      window.clearTimeout(timeout);
      timeout = window.setTimeout(() => setPending(false), 15_000);
    };
    const onClick = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const target = event.target;
      const element = target instanceof Element ? target : null;
      const link = element?.closest<HTMLAnchorElement>("a[href]");
      if (!link || link.hasAttribute("download") || (link.target && link.target !== "_self")) return;

      const destination = new URL(link.href, window.location.href);
      const current = new URL(window.location.href);
      if (destination.origin !== current.origin) return;
      if (destination.pathname === current.pathname && destination.search === current.search && destination.hash === current.hash) return;
      const repoPath = `/${encodeURIComponent(org)}/${encodeURIComponent(repo)}`;
      if (destination.pathname !== repoPath && !destination.pathname.startsWith(`${repoPath}/`)) return;
      // Let delegated link handlers enqueue client navigation before updating
      // this capture-phase listener's state. A synchronous render here can
      // interrupt query-only navigations such as switching repository branches.
      scheduledStart = window.setTimeout(start, 0);
    };
    const onProgrammaticNavigation = (event: Event) => {
      const detail = (event as CustomEvent<{ org?: string; repo?: string }>).detail;
      if (detail?.org === org && detail.repo === repo) start();
    };

    document.addEventListener("click", onClick, true);
    window.addEventListener("forge:repo-navigation-started", onProgrammaticNavigation);
    return () => {
      document.removeEventListener("click", onClick, true);
      window.removeEventListener("forge:repo-navigation-started", onProgrammaticNavigation);
      window.clearTimeout(scheduledStart);
      window.clearTimeout(timeout);
    };
  }, [org, repo]);

  if (!pending) return null;
  return (
    <div className="repo-navigation-progress" role="status" aria-label="Loading repository" aria-busy="true">
      <span className="sr-only">Loading repository…</span>
      <span className="repo-navigation-progress-bar" aria-hidden="true" />
    </div>
  );
}
