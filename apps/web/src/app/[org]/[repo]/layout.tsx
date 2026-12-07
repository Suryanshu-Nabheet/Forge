import { Suspense } from "react";
import { findVisibleRepo } from "@/server/authz";
import { repoSocial, forkParent, repoOpenCounts } from "@/server/api";
import { currentUser } from "@/server/session";
import { RepoSocialButtons } from "@/components/RepoSocialButtons";
import { RepoTabs } from "@/components/RepoTabs";
import { RepoNavigationProgress } from "@/components/RepoNavigationProgress";
import Link from "next/link";
import { Globe2, LockKeyhole } from "lucide-react";

export default async function RepoLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ org: string; repo: string }>;
}) {
  const { org, repo } = await params;
  const info = await findVisibleRepo(org, repo);
  if (!info) {
    return <div className="p-8 text-center text-[var(--text-dim)]">Repository not found: {org}/{repo}</div>;
  }
  const user = await currentUser();
  const [social, forkedFrom, openCounts] = await Promise.all([
    repoSocial(info.repoId, user?.id ?? null),
    forkParent(info.repoId),
    repoOpenCounts(info.repoId),
  ]);
  return (
    <div>
      <Suspense fallback={null}><RepoNavigationProgress org={org} repo={repo} defaultBranch={info.defaultBranch} /></Suspense>
      <div className="repo-heading">
        <div className="repo-heading-top flex items-center gap-3 flex-wrap">
          <h1 className="repo-title">
            <a href={`/${org}`} className="text-[var(--text-dim)] hover:text-[var(--text)]">{org}</a>
            <span className="text-[var(--text-faint)]" aria-hidden="true">/</span>
            <a href={`/${org}/${repo}`} className="font-semibold">{repo}</a>
            <span className="repo-visibility">
              {info.visibility === "public" ? <Globe2 size={12} aria-hidden="true" /> : <LockKeyhole size={12} aria-hidden="true" />}
              {info.visibility}
            </span>
          </h1>
          <span className="flex-1" />
          <RepoSocialButtons
            key={`${org}/${repo}`}
            org={org}
            repo={repo}
            social={social}
            signedIn={user !== null}
            forkedFrom={forkedFrom ? `${forkedFrom.orgSlug}/${forkedFrom.name}` : null}
          />
        </div>
        {forkedFrom && (
          <p className="text-[12px] text-[var(--text-faint)] mt-1">
            forked from{" "}
            <Link className="text-[var(--accent)]" href={`/${forkedFrom.orgSlug}/${forkedFrom.name}`}>
              {forkedFrom.orgSlug}/{forkedFrom.name}
            </Link>
          </p>
        )}
        {info.description && <p className="text-[13px] text-[var(--text-dim)] mt-2">{info.description}</p>}
        <RepoTabs org={org} repo={repo} openCounts={openCounts} />
      </div>
      {children}
    </div>
  );
}
