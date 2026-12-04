"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import {
  Activity, Bot, Code2, GitBranch, GitCommitHorizontal, GitPullRequest,
  Settings2, Tag,
} from "lucide-react";

const tabs = [
  { slug: "", label: "Code", Icon: Code2 },
  { slug: "commits", label: "Commits", Icon: GitCommitHorizontal },
  { slug: "branches", label: "Branches", Icon: GitBranch },
  { slug: "pulls", label: "Pull requests", Icon: GitPullRequest },
  { slug: "releases", label: "Releases", Icon: Tag },
  { slug: "issues", label: "Intents", Icon: Activity },
  { slug: "ask", label: "Ask AI", Icon: Bot },
  { slug: "settings", label: "Settings", Icon: Settings2 },
];

export function RepoTabs({ org, repo }: { org: string; repo: string }) {
  const pathname = usePathname();
  const base = "/" + org + "/" + repo;
  return (
    <nav aria-label="Repository navigation" className="repo-tabs">
      {tabs.map(({ slug, label, Icon }) => {
        const href = slug ? base + "/" + slug : base;
        const active = slug ? pathname === href || pathname.startsWith(href + "/") : pathname === base;
        return (
          <Link key={slug || "code"} href={href} aria-current={active ? "page" : undefined} className={"repo-tab" + (active ? " is-active" : "")}>
            <Icon size={15} aria-hidden="true" /><span>{label}</span>
          </Link>
        );
      })}
    </nav>
  );
}
