"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { reconcileOpenPullRequestCount } from "./repo-tab-counts";
import {
  Bot, CircleDot, Code2, GitBranch, GitCommitHorizontal, GitPullRequest,
  Settings2, Tag,
} from "lucide-react";

const tabs = [
  { slug: "", label: "Code", Icon: Code2 },
  { slug: "issues", label: "Issues", Icon: CircleDot },
  { slug: "pulls", label: "Pull requests", Icon: GitPullRequest },
  { slug: "commits", label: "Commits", Icon: GitCommitHorizontal },
  { slug: "branches", label: "Branches", Icon: GitBranch },
  { slug: "releases", label: "Releases", Icon: Tag },
  { slug: "ask", label: "Ask AI", Icon: Bot },
  { slug: "settings", label: "Settings", Icon: Settings2 },
];

export function RepoTabs({ org, repo, openCounts }: {
  org: string;
  repo: string;
  openCounts: { issues: number; pullRequests: number };
}) {
  const pathname = usePathname();
  const router = useRouter();
  const issueCount = openCounts.issues;
  const pullRequestCount = openCounts.pullRequests;
  const [counts, setCounts] = useState({ issues: issueCount, pullRequests: pullRequestCount });
  const countsRef = useRef(counts);
  const pendingPullRequestDelta = useRef(0);
  const repoKey = `${org}/${repo}`;
  const previousRepoKey = useRef(repoKey);
  const [announcement, setAnnouncement] = useState("");
  useEffect(() => {
    const changedRepository = previousRepoKey.current !== repoKey;
    const reconciledPullCount = reconcileOpenPullRequestCount(
      pullRequestCount,
      countsRef.current.pullRequests,
      pendingPullRequestDelta.current,
      !changedRepository,
    );
    pendingPullRequestDelta.current = reconciledPullCount.pendingDelta;
    const nextCounts = { issues: issueCount, pullRequests: reconciledPullCount.count };
    if (!changedRepository) {
      const changes = [
        nextCounts.issues !== countsRef.current.issues && `Open issue count is now ${nextCounts.issues}.`,
        nextCounts.pullRequests !== countsRef.current.pullRequests && `Open pull request count is now ${nextCounts.pullRequests}.`,
      ].filter(Boolean);
      if (changes.length > 0) setAnnouncement(changes.join(" "));
    }
    previousRepoKey.current = repoKey;
    countsRef.current = nextCounts;
    setCounts(nextCounts);
  }, [issueCount, pullRequestCount, repoKey]);
  useEffect(() => {
    const onIssueCountChanged = (event: Event) => {
      const detail = (event as CustomEvent<{ org?: string; repo?: string; delta?: number }>).detail;
      if (detail?.org !== org || detail.repo !== repo || (detail.delta !== 1 && detail.delta !== -1)) return;
      const nextCounts = { ...countsRef.current, issues: Math.max(0, countsRef.current.issues + detail.delta) };
      if (nextCounts.issues === countsRef.current.issues) return;
      countsRef.current = nextCounts;
      setCounts(nextCounts);
      setAnnouncement(`Open issue count is now ${nextCounts.issues}.`);
    };
    window.addEventListener("forge:repo-issue-count-changed", onIssueCountChanged);
    return () => window.removeEventListener("forge:repo-issue-count-changed", onIssueCountChanged);
  }, [org, repo]);
  useEffect(() => {
    const onPullStatusChanged = (event: Event) => {
      const detail = (event as CustomEvent<{
        org?: string;
        repo?: string;
        previousStatus?: string;
        status?: string;
      }>).detail;
      if (detail?.org !== org || detail.repo !== repo || !detail.previousStatus || !detail.status) return;
      const wasOpen = detail.previousStatus === "open";
      const isOpen = detail.status === "open";
      if (wasOpen === isOpen) return;
      const delta = isOpen ? 1 : -1;
      pendingPullRequestDelta.current += delta;
      const nextCount = Math.max(0, countsRef.current.pullRequests + delta);
      if (nextCount === countsRef.current.pullRequests) return;
      const nextCounts = { ...countsRef.current, pullRequests: nextCount };
      countsRef.current = nextCounts;
      setCounts(nextCounts);
      setAnnouncement(`Open pull request count is now ${nextCount}.`);
    };
    window.addEventListener("forge:pull-status-changed", onPullStatusChanged);
    return () => window.removeEventListener("forge:pull-status-changed", onPullStatusChanged);
  }, [org, repo]);
  useEffect(() => {
    const key = `forge:pending-issue-count:${pathname}`;
    let expectedCount: number;
    try {
      const stored = window.sessionStorage.getItem(key);
      if (stored === null) return;
      expectedCount = Number(stored);
      window.sessionStorage.removeItem(key);
    } catch {
      return;
    }
    if (!Number.isInteger(expectedCount) || expectedCount < 0) return;
    const nextCounts = { ...countsRef.current, issues: Math.max(countsRef.current.issues, expectedCount) };
    countsRef.current = nextCounts;
    setCounts(nextCounts);
    setAnnouncement(`Open issue count is now ${nextCounts.issues}.`);
  }, [pathname]);
  useEffect(() => {
    const key = `forge:pending-pull-request-count:${pathname}`;
    let expectedCount: number;
    try {
      const stored = window.sessionStorage.getItem(key);
      if (stored === null) return;
      expectedCount = Number(stored);
      window.sessionStorage.removeItem(key);
    } catch {
      return;
    }
    if (!Number.isInteger(expectedCount) || expectedCount < 0) return;
    const currentCount = countsRef.current.pullRequests;
    const nextCount = Math.max(currentCount, expectedCount);
    const delta = nextCount - currentCount;
    pendingPullRequestDelta.current += delta;
    if (!delta) return;
    const nextCounts = { ...countsRef.current, pullRequests: nextCount };
    countsRef.current = nextCounts;
    setCounts(nextCounts);
    setAnnouncement(`Open pull request count is now ${nextCount}.`);
  }, [pathname]);
  useEffect(() => {
    let wasHidden = document.visibilityState === "hidden";
    let refreshTimer: ReturnType<typeof setTimeout> | null = null;
    const cancelRefresh = () => {
      if (!refreshTimer) return;
      clearTimeout(refreshTimer);
      refreshTimer = null;
    };
    const refreshWhenVisible = () => {
      if (document.visibilityState === "hidden") {
        wasHidden = true;
        cancelRefresh();
        return;
      }
      if (!wasHidden) return;
      wasHidden = false;
      // Defer revalidation until the user has a chance to continue a pending
      // client navigation. Cancel it on a route change or direct interaction.
      refreshTimer = setTimeout(() => {
        refreshTimer = null;
        if (document.visibilityState === "visible") router.refresh();
      }, 250);
    };
    document.addEventListener("visibilitychange", refreshWhenVisible);
    document.addEventListener("pointerdown", cancelRefresh);
    document.addEventListener("keydown", cancelRefresh);
    document.addEventListener("submit", cancelRefresh);
    return () => {
      cancelRefresh();
      document.removeEventListener("visibilitychange", refreshWhenVisible);
      document.removeEventListener("pointerdown", cancelRefresh);
      document.removeEventListener("keydown", cancelRefresh);
      document.removeEventListener("submit", cancelRefresh);
    };
  }, [pathname, router]);
  const base = "/" + org + "/" + repo;
  return (
    <nav aria-label="Repository navigation" className="repo-tabs" data-issue-count={counts.issues} data-pull-request-count={counts.pullRequests}>
      <span className="sr-only repo-tab-count-announcement" aria-live="polite" aria-atomic="true">{announcement}</span>
      {tabs.map(({ slug, label, Icon }) => {
        const href = slug ? base + "/" + slug : base;
        const active = slug ? pathname === href || pathname.startsWith(href + "/") : pathname === base;
        const count = slug === "issues" ? counts.issues : slug === "pulls" ? counts.pullRequests : 0;
        return (
          <Link key={slug || "code"} href={href} aria-current={active ? "page" : undefined} className={"repo-tab" + (active ? " is-active" : "")}>
            <Icon size={15} aria-hidden="true" /><span>{label}</span>
            {count > 0 && <span className="repo-tab-count" aria-label={`${count} open`}>{count}</span>}
          </Link>
        );
      })}
    </nav>
  );
}
