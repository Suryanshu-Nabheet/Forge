"use client";

import { useCallback, useEffect, useRef } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";

export function RepoNavigationProgress({ org, repo, defaultBranch }: { org: string; repo: string; defaultBranch: string }) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const routeKey = `${pathname}?${searchParams.toString()}`;
  const previousRoute = useRef(routeKey);
  const progressRef = useRef<HTMLDivElement>(null);
  const pendingRef = useRef(false);
  const timeoutRef = useRef<number | null>(null);
  const routeRecoveryRef = useRef<number | null>(null);
  const routeRecoveryTargetRef = useRef<string | null>(null);
  const historyRecoveryRef = useRef<number | null>(null);
  const renderedContentRef = useRef<string | null>(null);

  const hide = useCallback(() => {
    pendingRef.current = false;
    progressRef.current?.setAttribute("hidden", "");
    progressRef.current?.setAttribute("aria-busy", "false");
    if (timeoutRef.current !== null) window.clearTimeout(timeoutRef.current);
    timeoutRef.current = null;
  }, []);
  const start = useCallback(() => {
    pendingRef.current = true;
    progressRef.current?.removeAttribute("hidden");
    progressRef.current?.setAttribute("aria-busy", "true");
    if (timeoutRef.current !== null) window.clearTimeout(timeoutRef.current);
    timeoutRef.current = window.setTimeout(hide, 15_000);
  }, [hide]);

  useEffect(() => {
    if (previousRoute.current === routeKey) return;
    previousRoute.current = routeKey;
    const current = new URL(window.location.href);
    const currentRoute = `${current.pathname}?${new URLSearchParams(current.search).toString()}`;
    const repoPath = `/${encodeURIComponent(org)}/${encodeURIComponent(repo)}`;
    // Next can update its route context before the address bar commits. Keep
    // the bounded document fallback active until both report the destination.
    if (routeRecoveryRef.current !== null
      && (currentRoute !== routeKey || currentRoute !== routeRecoveryTargetRef.current)) return;
    if (current.pathname === repoPath) {
      const expectedBranch = current.searchParams.get("ref") ?? defaultBranch;
      const expectedPath = current.searchParams.get("path") ?? "";
      if (renderedContentRef.current !== `${expectedBranch}\0${expectedPath}`) {
        start();
        return;
      }
    }
    if (routeRecoveryRef.current !== null) {
      window.clearTimeout(routeRecoveryRef.current);
      routeRecoveryRef.current = null;
      routeRecoveryTargetRef.current = null;
    }
    if (historyRecoveryRef.current !== null) window.clearTimeout(historyRecoveryRef.current);
    historyRecoveryRef.current = null;
    if (timeoutRef.current !== null) window.clearTimeout(timeoutRef.current);
    hide();
  }, [defaultBranch, hide, org, repo, routeKey, start]);

  useEffect(() => {
    const reportFallback = (reason: "route_not_committed" | "content_not_rendered") => {
      navigator.sendBeacon(
        "/internal/metrics/repository-navigation-fallback",
        new Blob([JSON.stringify({ reason })], { type: "application/json" }),
      );
    };
    const scheduleRouteRecovery = (destination: URL) => {
      const destinationRoute = `${destination.pathname}?${new URLSearchParams(destination.search).toString()}`;
      const expectedBranch = destination.searchParams.get("ref") ?? defaultBranch;
      const expectedPath = destination.searchParams.get("path") ?? "";
      const expectedContent = `${expectedBranch}\0${expectedPath}`;
      if (routeRecoveryRef.current !== null) window.clearTimeout(routeRecoveryRef.current);
      routeRecoveryTargetRef.current = destinationRoute;
      routeRecoveryRef.current = window.setTimeout(() => {
        const current = new URL(window.location.href);
        const currentRoute = `${current.pathname}?${new URLSearchParams(current.search).toString()}`;
        const fileRouteDidNotRender = destination.pathname === `/${encodeURIComponent(org)}/${encodeURIComponent(repo)}`
          && renderedContentRef.current !== expectedContent;
        const shouldFallbackToDocument = currentRoute !== destinationRoute || fileRouteDidNotRender;
        routeRecoveryRef.current = null;
        routeRecoveryTargetRef.current = null;
        if (shouldFallbackToDocument) {
          const reason = currentRoute === destinationRoute ? "content_not_rendered" : "route_not_committed";
          reportFallback(reason);
          try {
            const focusKey = `forge:file-finder-focus:${org}/${repo}`;
            if (sessionStorage.getItem(focusKey) === destinationRoute) {
              sessionStorage.setItem(`${focusKey}:document-recovery`, destinationRoute);
            }
          } catch {
            // File-finder focus restoration is best effort without storage.
          }
          // The address bar may already have committed this App Router entry
          // while the matching tree did not render. Replace that stale entry
          // when reloading it; assigning the same URL would add a duplicate
          // history item and make the next Back action appear to do nothing.
          if (currentRoute === destinationRoute) window.location.replace(destination.toString());
          else window.location.assign(destination.toString());
        } else {
          hide();
        }
      }, 2_000);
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
      scheduleRouteRecovery(destination);
    };
    const onProgrammaticNavigation = (event: Event) => {
      const detail = (event as CustomEvent<{ org?: string; repo?: string; href?: string }>).detail;
      if (detail?.org !== org || detail.repo !== repo) return;
      start();
      if (!detail.href) return;

      const destination = new URL(detail.href, window.location.href);
      scheduleRouteRecovery(destination);
    };
    const onRouteRendered = (event: Event) => {
      const detail = (event as CustomEvent<{ org?: string; repo?: string; branch?: string; path?: string }>).detail;
      if (detail?.org !== org || detail.repo !== repo || !detail.branch) return;
      renderedContentRef.current = `${detail.branch}\0${detail.path ?? ""}`;
      const current = new URL(window.location.href);
      const repoPath = `/${encodeURIComponent(org)}/${encodeURIComponent(repo)}`;
      if (current.pathname !== repoPath) return;
      // A superseded RSC response may replace the file-finder trigger after
      // the destination route has already rendered. Focus still belongs on
      // the visible trigger when this navigation is pending, even if these
      // server props describe the stale route rather than the current URL.
      restoreFileFinderFocus(org, repo, current.pathname + current.search);
      const branch = current.searchParams.get("ref") ?? defaultBranch;
      const path = current.searchParams.get("path") ?? "";
      if (renderedContentRef.current === `${branch}\0${path}`) {
        if (routeRecoveryRef.current !== null) window.clearTimeout(routeRecoveryRef.current);
        routeRecoveryRef.current = null;
        routeRecoveryTargetRef.current = null;
        if (historyRecoveryRef.current !== null) window.clearTimeout(historyRecoveryRef.current);
        historyRecoveryRef.current = null;
        hide();
      }
    };
    const onHistoryNavigation = () => {
      if (routeRecoveryRef.current !== null) window.clearTimeout(routeRecoveryRef.current);
      routeRecoveryRef.current = null;
      routeRecoveryTargetRef.current = null;
      const destination = new URL(window.location.href);
      const repoPath = `/${encodeURIComponent(org)}/${encodeURIComponent(repo)}`;
      if (destination.pathname !== repoPath) return;
      const destinationRoute = `${destination.pathname}?${new URLSearchParams(destination.search).toString()}`;
      const expectedBranch = destination.searchParams.get("ref") ?? defaultBranch;
      const expectedPath = destination.searchParams.get("path") ?? "";
      const expectedContent = `${expectedBranch}\0${expectedPath}`;
      // Next usually restores cached history entries immediately. If the URL
      // changes before the file tree receives its new server props, refresh the
      // current destination after the cached history transition has settled.
      window.setTimeout(() => {
        const current = new URL(window.location.href);
        const currentRoute = `${current.pathname}?${new URLSearchParams(current.search).toString()}`;
        if (currentRoute !== destinationRoute || renderedContentRef.current === expectedContent) return;
        start();
        router.refresh();
        if (historyRecoveryRef.current !== null) window.clearTimeout(historyRecoveryRef.current);
        historyRecoveryRef.current = window.setTimeout(() => {
          const latest = new URL(window.location.href);
          const latestRoute = `${latest.pathname}?${new URLSearchParams(latest.search).toString()}`;
          if (latestRoute === destinationRoute && renderedContentRef.current !== expectedContent) {
            window.location.reload();
          }
          historyRecoveryRef.current = null;
        }, 2_000);
      }, 100);
    };

    document.addEventListener("click", onClick, true);
    window.addEventListener("forge:repo-navigation-started", onProgrammaticNavigation);
    window.addEventListener("forge:repo-route-rendered", onRouteRendered);
    window.addEventListener("popstate", onHistoryNavigation);
    return () => {
      document.removeEventListener("click", onClick, true);
      window.removeEventListener("forge:repo-navigation-started", onProgrammaticNavigation);
      window.removeEventListener("forge:repo-route-rendered", onRouteRendered);
      window.removeEventListener("popstate", onHistoryNavigation);
      if (timeoutRef.current !== null) window.clearTimeout(timeoutRef.current);
      if (routeRecoveryRef.current !== null) window.clearTimeout(routeRecoveryRef.current);
      if (historyRecoveryRef.current !== null) window.clearTimeout(historyRecoveryRef.current);
      timeoutRef.current = null;
      routeRecoveryRef.current = null;
      routeRecoveryTargetRef.current = null;
      historyRecoveryRef.current = null;
    };
  }, [defaultBranch, hide, org, repo, router, start]);

  return (
    <div ref={progressRef} className="repo-navigation-progress" hidden role="status" aria-label="Loading repository" aria-live="polite" aria-atomic="true" aria-busy="false">
      <span className="sr-only">Loading repository…</span>
      <span className="repo-navigation-progress-bar" aria-hidden="true" />
    </div>
  );
}

function restoreFileFinderFocus(org: string, repo: string, destination: string): void {
  try {
    const key = `forge:file-finder-focus:${org}/${repo}`;
    if (sessionStorage.getItem(key) !== destination) return;
    let attempts = 0;
    let finished = false;
    let settleTimer: number | null = null;
    let retryTimer: number | null = null;
    let observer: MutationObserver | null = null;
    const finish = (clearDestination: boolean) => {
      if (finished) return;
      finished = true;
      if (settleTimer !== null) window.clearTimeout(settleTimer);
      if (retryTimer !== null) window.clearTimeout(retryTimer);
      observer?.disconnect();
      window.removeEventListener("pointerdown", cancelRestore);
      window.removeEventListener("keydown", cancelRestore);
      if (clearDestination && sessionStorage.getItem(key) === destination) sessionStorage.removeItem(key);
    };
    const cancelRestore = () => finish(true);
    const restore = () => {
      if (finished) return;
      if (sessionStorage.getItem(key) !== destination
        || `${window.location.pathname}${window.location.search}` !== destination) {
        finish(false);
        return;
      }
      const trigger = [...document.querySelectorAll<HTMLButtonElement>(".code-file-search-trigger")]
        .find((button) => button.getClientRects().length > 0 && !button.closest("[hidden]"));
      if (!trigger) {
        if (attempts++ < 40) retryTimer = window.setTimeout(restore, 50);
        else finish(true);
        return;
      }
      const activeElement = document.activeElement;
      if (activeElement !== trigger) {
        trigger.focus();
      }
      if (document.activeElement === trigger) {
        // A slower, superseded RSC response can replace the route controls
        // after the current route rendered. Keep focus recovery armed briefly
        // so that replacement does not strand keyboard users on the document.
        // Stop polling after the route settles, but keep the intent until the
        // user interacts or navigates elsewhere. A superseded RSC response
        // can arrive after this short polling window and replace the trigger.
        if (settleTimer === null) settleTimer = window.setTimeout(() => finish(false), 2_000);
        retryTimer = window.setTimeout(restore, 50);
        return;
      }
      if (attempts++ < 40) retryTimer = window.setTimeout(restore, 50);
      else finish(true);
    };
    window.addEventListener("pointerdown", cancelRestore, { once: true });
    window.addEventListener("keydown", cancelRestore, { once: true });
    observer = new MutationObserver(() => {
      if (document.activeElement === document.body || !document.activeElement?.isConnected) restore();
    });
    observer.observe(document.body, { childList: true, subtree: true });
    retryTimer = window.setTimeout(restore, 50);
  } catch {
    // Focus restoration is best effort when storage is unavailable.
  }
}
