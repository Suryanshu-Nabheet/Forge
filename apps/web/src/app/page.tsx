import { listReposPage, recentActivity } from "@/server/api";
import { currentUser } from "@/server/session";
import { encodeRepoCursor, parseRepoCursor } from "@/server/repo-cursor";
import { Activity, FolderGit2, Plus } from "lucide-react";
import { ForgeMark } from "@/components/ForgeBrand";

export const dynamic = "force-dynamic";

const PAGE_SIZE = 30;

function pageHref(cursor: Parameters<typeof encodeRepoCursor>[0], direction: "older" | "newer"): string {
  return `/?direction=${direction}&cursor=${encodeRepoCursor(cursor)}`;
}

export default async function Dashboard({ searchParams }: {
  searchParams: Promise<{ cursor?: string; direction?: string }>;
}) {
  const params = await searchParams;
  const user = await currentUser();
  const cursor = parseRepoCursor(params.cursor);
  const direction = cursor && params.direction === "newer" ? "newer" : "older";
  const [repoPage, activity] = await Promise.all([
    listReposPage(user?.id ?? null, { cursor, direction, limit: PAGE_SIZE }),
    recentActivity(15, user?.id ?? null),
  ]);
  const repos = repoPage.repos;

  return (
    <div>
    <div className="page-heading flex flex-wrap items-center justify-between gap-4">
      <div>
        <h1>Your workspace</h1>
        <p>Repositories and recent work across your Forge account.</p>
      </div>
      <a href="/new" className="btn btn-primary min-h-9 px-3"><Plus size={16} aria-hidden="true" />New repository</a>
    </div>
    <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
      <section className="lg:col-span-2">
        <div className="flex items-center justify-between mb-4">
          <h2 className="text-base font-semibold flex items-center gap-2"><FolderGit2 size={17} aria-hidden="true" />Repositories</h2>
        </div>
        {repos.length === 0 && !cursor ? (
          <div className="card empty-state">
            <div className="glyph flex justify-center"><ForgeMark size={38} /></div>
            <h3>No repositories yet</h3>
            <p>Create your first repository, then <code className="mono">git push</code> to it — the autonomous pipeline takes over from there.</p>
            <div className="mt-4"><a href="/new" className="btn btn-primary">New repository</a></div>
          </div>
        ) : repos.length === 0 ? (
          <div className="card p-6 text-center text-[13px] text-[var(--text-dim)]">
            No repositories on this page. <a className="text-[var(--accent)] hover:underline" href="/">Return to the newest repositories.</a>
          </div>
        ) : (
          <div className="card divide-y">
            {repos.map((r) => (
              <a key={r.id} href={`/${r.orgSlug}/${r.name}`} className="block px-4 py-3 hover:bg-[var(--bg-hover)] transition-colors">
                <div className="flex items-baseline gap-2">
                  <span className="font-medium">{r.orgSlug}/<span className="text-[var(--accent)]">{r.name}</span></span>
                  <span className="text-[10px] uppercase tracking-wide border border-[var(--border-strong)] rounded-full px-1.5 py-px text-[var(--text-faint)]">
                    {r.visibility}
                  </span>
                  <span className="flex-1" />
                  {r.openPrCount > 0 && (
                    <span className="text-xs text-[var(--purple)]">● {r.openPrCount} PR{r.openPrCount === 1 ? "" : "s"}</span>
                  )}
                  {r.openIntentCount > 0 && (
                    <span className="text-xs text-[var(--green)]">◍ {r.openIntentCount} intent{r.openIntentCount === 1 ? "" : "s"}</span>
                  )}
                </div>
                {r.description && <p className="text-[13px] text-[var(--text-dim)] mt-0.5">{r.description}</p>}
              </a>
            ))}
          </div>
        )}
        {repos.length > 0 && (repoPage.hasNewer || repoPage.hasOlder) && (
          <nav aria-label="Repository pages" className="mt-4 flex justify-between text-[13px]">
            {repoPage.hasNewer && repoPage.newerCursor ? (
              <a className="text-[var(--accent)] hover:underline" href={pageHref(repoPage.newerCursor, "newer")}>← Newer repositories</a>
            ) : <span />}
            {repoPage.hasOlder && repoPage.olderCursor ? (
              <a className="text-[var(--accent)] hover:underline" href={pageHref(repoPage.olderCursor, "older")}>Older repositories →</a>
            ) : <span />}
          </nav>
        )}
      </section>

      <section>
        <h2 className="text-base font-semibold mb-4 flex items-center gap-2"><Activity size={17} aria-hidden="true" />Activity</h2>
        <div className="card divide-y">
          {activity.length === 0 ? (
            <div className="p-4 text-[var(--text-dim)] text-[13px] text-center">Quiet for now — pushes, PRs, and releases will appear here.</div>
          ) : (
            activity.map((a) => (
              <div key={a.id} className="px-4 py-2.5 text-[13px]">
                <span className="text-[var(--text-faint)] mono text-xs">{a.type}</span>
                <span className="ml-2">{typeof a.data?.title === "string" ? a.data.title : ""}</span>
              </div>
            ))
          )}
        </div>
      </section>
    </div>
    </div>
  );
}
