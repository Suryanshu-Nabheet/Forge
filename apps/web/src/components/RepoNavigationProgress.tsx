"use client";

import { useEffect, useRef } from "react";
import { usePathname, useSearchParams } from "next/navigation";

export function RepoNavigationProgress({ org, repo }: { org: string; repo: string }) {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const routeKey = `${pathname}?${searchParams.toString()}`;
  const previousRoute = useRef(routeKey);
  const progressRef = useRef<HTMLDivElement>(null);
  const pendingRef = useRef(false);
  const timeoutRef = useRef<number | null>(null);

  useEffect(() => {
    if (previousRoute.current === routeKey) return;
    previousRoute.current = routeKey;
    pendingRef.current = false;
    if (timeoutRef.current !== null) window.clearTimeout(timeoutRef.current);
    timeoutRef.current = null;
    progressRef.current?.setAttribute("hidden", "");
    progressRef.current?.setAttribute("aria-busy", "false");
  }, [routeKey]);

  useEffect(() => {
    const hide = () => {
      pendingRef.current = false;
      progressRef.current?.setAttribute("hidden", "");
      progressRef.current?.setAttribute("aria-busy", "false");
      timeoutRef.current = null;
    };
    const start = () => {
      pendingRef.current = true;
      progressRef.current?.removeAttribute("hidden");
      progressRef.current?.setAttribute("aria-busy", "true");
      if (timeoutRef.current !== null) window.clearTimeout(timeoutRef.current);
      timeoutRef.current = window.setTimeout(hide, 15_000);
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
      // Hash-only links scroll within the current page and do not start a route transition.
      if (destination.pathname === current.pathname && destination.search === current.search) return;
      const repoPath = `/${encodeURIComponent(org)}/${encodeURIComponent(repo)}`;
      if (destination.pathname !== repoPath && !destination.pathname.startsWith(`${repoPath}/`)) return;
      // Update the indicator in place: a React state update in this shared
      // layout can interrupt the Next.js route transition started by the link.
      start();
    };
    const onProgrammaticNavigation = (event: Event) => {
      const detail = (event as CustomEvent<{ org?: string; repo?: string }>).detail;
      if (detail?.org === org && detail.repo === repo) start();
    };
    const onHistoryNavigation = () => {
      const destination = new URL(window.location.href);
      const repoPath = `/${encodeURIComponent(org)}/${encodeURIComponent(repo)}`;
      if (destination.pathname !== repoPath && !destination.pathname.startsWith(`${repoPath}/`)) return;
      const destinationRoute = `${destination.pathname}?${new URLSearchParams(destination.search).toString()}`;
      if (previousRoute.current === destinationRoute) return;
      // Next may commit a cached history entry before this event reaches us.
      // Start only if the destination is still pending on the next task.
      window.setTimeout(() => {
        if (previousRoute.current !== destinationRoute) start();
      }, 0);
    };

    document.addEventListener("click", onClick, true);
    window.addEventListener("forge:repo-navigation-started", onProgrammaticNavigation);
    window.addEventListener("popstate", onHistoryNavigation);
    return () => {
      document.removeEventListener("click", onClick, true);
      window.removeEventListener("forge:repo-navigation-started", onProgrammaticNavigation);
      window.removeEventListener("popstate", onHistoryNavigation);
      if (timeoutRef.current !== null) window.clearTimeout(timeoutRef.current);
      timeoutRef.current = null;
    };
  }, [org, repo]);

  return (
    <div ref={progressRef} className="repo-navigation-progress" hidden role="status" aria-label="Loading repository" aria-live="polite" aria-atomic="true" aria-busy="false">
      <span className="sr-only">Loading repository…</span>
      <span className="repo-navigation-progress-bar" aria-hidden="true" />
    </div>
  );
}
