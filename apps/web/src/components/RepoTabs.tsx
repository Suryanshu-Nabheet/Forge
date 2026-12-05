"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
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
  const previousPath = useRef(pathname);
  useEffect(() => {
    setCounts({ issues: issueCount, pullRequests: pullRequestCount });
  }, [issueCount, pullRequestCount]);
  useEffect(() => {
    const onIssueCreated = () => setCounts((current) => ({ ...current, issues: current.issues + 1 }));
    window.addEventListener("forge:repo-issue-created", onIssueCreated);
    return () => window.removeEventListener("forge:repo-issue-created", onIssueCreated);
  }, []);
  useEffect(() => {
    if (previousPath.current === pathname) return;
    previousPath.current = pathname;
    router.refresh();
  }, [pathname, router]);
  const base = "/" + org + "/" + repo;
  return (
    <nav aria-label="Repository navigation" className="repo-tabs">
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
