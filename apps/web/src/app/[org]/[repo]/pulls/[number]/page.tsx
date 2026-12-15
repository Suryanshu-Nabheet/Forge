import { eq } from "drizzle-orm";
import { db, users, prReviewRequests } from "@forge/db";
import { findVisibleRepo } from "@/server/authz";
import { getPr, prDiff, prComments, prPreviews, prJobEventPage, listApprovals } from "@/server/api";
import { repoGitDir, isMergeable, DiffTooLargeError } from "@forge/git";
import type { DiffTooLargeReason } from "@forge/git";
import { prRiskColor, riskLabel } from "@/components/risk";
import { PrActions } from "@/components/PrActions";
import { PrStatusBadge } from "@/components/PrStatusBadge";
import { Markdown } from "@/components/Markdown";
import { LiveLogs } from "@/components/LiveLogs";
import { DiffCommentBox, ThreadResolveButton } from "@/components/DiffCommentBox";
import { DiffLimitNotice } from "@/components/DiffLimitNotice";

export const dynamic = "force-dynamic";

export default async function PrPage({ params }: { params: Promise<{ org: string; repo: string; number: string }> }) {
  const { org, repo, number } = await params;
  const num = Number(number);
  const info = await findVisibleRepo(org, repo);
  if (!info) return <div className="text-[var(--text-dim)]">not found</div>;
  const pr = await getPr(info.repoId, num);
  if (!pr) return <div className="text-[var(--text-dim)]">PR #{num} not found</div>;

  const gitDir = repoGitDir(org, repo);
  const [diffResult, comments, previews, jobEventPage, approvals, reviewers] = await Promise.all([
    prDiff(gitDir, pr.baseSha, pr.headSha)
      .then((files) => ({ files, tooLargeReason: null as DiffTooLargeReason | null }))
      .catch((error: unknown) => {
        if (error instanceof DiffTooLargeError) return { files: [], tooLargeReason: error.reason };
        throw error;
      }),
    prComments(pr.id),
    prPreviews(pr.id),
    prJobEventPage(pr.id),
    listApprovals(pr.id),
    db.select({ handle: users.handle, source: prReviewRequests.source })
      .from(prReviewRequests)
      .innerJoin(users, eq(users.id, prReviewRequests.userId))
      .where(eq(prReviewRequests.prId, pr.id)),
  ]);
  const diff = diffResult.files;
  const diffTooLargeReason = diffResult.tooLargeReason;
  const localInspection = pr.baseSha && pr.headSha && /^[0-9a-f]{40}$/i.test(pr.baseSha) && /^[0-9a-f]{40}$/i.test(pr.headSha)
    ? { baseSha: pr.baseSha, headSha: pr.headSha }
    : undefined;
  // Conflict badge: base←head merges cleanly? (Only meaningful while open.)
  const mergeable = pr.status === "open" && pr.baseSha && pr.headSha
    ? await isMergeable(gitDir, pr.baseSha, pr.headSha)
    : null;

  const aiComments = comments.filter((c) => c.kind === "ai_review");
  const humanComments = comments.filter((c) => c.kind === "human");
  // Comments without a diff anchor (from the top-level comment box).
  const generalComments = comments.filter((c) => c.path === null);
  const latestPreview = previews[0] ?? null;
  const totalAdd = diff.reduce((n, f) => n + f.additions, 0);
  const totalDel = diff.reduce((n, f) => n + f.deletions, 0);

  return (
    <div>
      <div className="flex items-baseline gap-3 flex-wrap mb-1">
        <h1 className="text-lg font-semibold">{pr.title}</h1>
        <span className="text-[var(--text-faint)]">#{pr.number}</span>
        <PrStatusBadge org={org} repo={repo} number={pr.number} status={pr.status} />
        {mergeable === false && (
          <span className="text-xs text-[var(--red)] border border-[var(--red)] rounded-full px-2 py-px">
            ✕ conflicts with base
          </span>
        )}
        {mergeable === true && pr.status === "open" && (
          <span className="text-xs text-[var(--green)] border border-[var(--green)] rounded-full px-2 py-px">
            ✓ mergeable
          </span>
        )}
      </div>
      {reviewers.length > 0 && (
        <div className="flex items-center gap-2 mb-1 flex-wrap text-[12px]">
          <span className="text-[var(--text-faint)] uppercase tracking-wide text-[10px]">reviewers</span>
          {reviewers.map((rv) => (
            <a key={rv.handle} href={`/u/${rv.handle}`}
              className="border border-[var(--border-strong)] rounded-full px-2 py-px text-[var(--text-dim)] hover:text-[var(--accent)]">
              {rv.handle}{rv.source === "codeowners" ? " ⚙" : ""}
            </a>
          ))}
        </div>
      )}
      <div className="text-[13px] text-[var(--text-dim)] mb-4 mono">
        {pr.headBranch} → {pr.baseBranch} · {diffTooLargeReason
          ? "diff exceeds display limits"
          : `${totalAdd}+ ${totalDel}− · ${diff.length} file${diff.length === 1 ? "" : "s"}`}
      </div>
      {pr.description?.trim() && (
        <section className="card p-4 mb-4" aria-labelledby="pr-description-heading">
          <h2 id="pr-description-heading" className="text-xs font-semibold uppercase tracking-wide text-[var(--text-faint)] mb-2">Description</h2>
          <Markdown text={pr.description} className="text-[13px] leading-relaxed" />
        </section>
      )}

      {(pr.riskScore !== null || latestPreview) && (
        <section className="pr-checks card mb-4" aria-label="Pull request checks">
          {pr.riskScore !== null && (
            <div className="pr-check-row">
              <span className={`pr-check-score ${prRiskColor(pr.riskScore)}`}>{Math.round(pr.riskScore)}</span>
              <div className="pr-check-copy">
                <div className="pr-check-heading">
                  <strong>Autonomous review</strong>
                  <span className="pr-check-context">{pr.reviewMode ? `${pr.reviewMode} mode` : "mode not recorded"}</span>
                  <span className="pr-check-context">Risk {riskLabel(pr.riskScore)}</span>
                </div>
                <p className="pr-check-description">{pr.riskSummary}</p>
              </div>
            </div>
          )}
          {latestPreview && (
            <div className="pr-check-row">
              <span className={`pr-check-build-icon is-${latestPreview.status}`} aria-hidden="true">
                {latestPreview.status === "succeeded" || latestPreview.status === "running" ? "✓" : latestPreview.status === "failed" ? "×" : "·"}
              </span>
              <div className="pr-check-copy">
                <div className="pr-check-heading">
                  <strong>{latestPreview.url ? "Live preview" : latestPreview.status === "building" ? "Preview build" : "Build check"}</strong>
                  <PreviewStatus status={latestPreview.status} adapter={latestPreview.adapter} />
                  <span className="pr-check-metadata">{latestPreview.commitSha.slice(0, 7)}</span>
                  {latestPreview.durationMs !== null && (
                    <span className="pr-check-metadata">{(latestPreview.durationMs / 1000).toFixed(1)}s</span>
                  )}
                </div>
                {latestPreview.url ? (
                  <p className="pr-check-description">
                    <a href={latestPreview.url} target="_blank" rel="noreferrer">Open live preview</a>
                    {latestPreview.expiresAt && <span> · Expires {new Date(latestPreview.expiresAt).toLocaleTimeString()}</span>}
                  </p>
                ) : latestPreview.status === "exited" && latestPreview.expiresAt ? (
                  <p className="pr-check-description">This live preview has expired.</p>
                ) : latestPreview.status === "exited" && pr.status !== "open" ? (
                  <p className="pr-check-description">The live preview stopped when this pull request closed.</p>
                ) : latestPreview.status === "exited" ? (
                  <p className="pr-check-description">This live preview is no longer running.</p>
                ) : latestPreview.status === "building" ? (
                  <p className="pr-check-description">The build is running in an isolated preview environment.</p>
                ) : latestPreview.status === "failed" ? (
                  <p className="pr-check-description">The build or app startup failed. See the logs below.</p>
                ) : (
                  <p className="pr-check-description">This commit has a build check but no live start script.</p>
                )}
              </div>
            </div>
          )}
        </section>
      )}
      <LiveLogs
        key={`${org}/${repo}/${pr.number}`}
        org={org}
        repo={repo}
        prNumber={pr.number}
        initial={jobEventPage.events.map((e) => ({ id: e.id, level: e.level, message: e.message }))}
        initialBefore={jobEventPage.before}
        initialHasOlder={jobEventPage.hasMore}
        defaultOpen={latestPreview?.status === "building" || latestPreview?.status === "running" || latestPreview?.status === "failed"}
      />

      {/* Actions */}
      <PrActions org={org} repo={repo} number={pr.number} status={pr.status} statusVersion={pr.updatedAt.toISOString()} approvals={approvals} />

      {/* Diff */}
      <div className="space-y-4">
        {diffTooLargeReason && <DiffLimitNotice reason={diffTooLargeReason} localInspection={localInspection} />}
        {!diffTooLargeReason && diff.length === 0 && <div className="card p-6 text-center text-[var(--text-dim)] text-[13px]">No file changes.</div>}
        {diff.map((f) => (
          <DiffFileCard key={f.path} file={f} comments={aiComments.concat(humanComments)} org={org} repo={repo} number={pr.number} />
        ))}
      </div>

      {/* General (non-inline) comments */}
      {generalComments.length > 0 && (
        <div className="card p-4 mt-4">
          <h2 className="text-sm font-semibold mb-2">Conversation</h2>
          <div className="space-y-3">
            {generalComments.map((c) => (
              <div key={c.id} className="p-2.5 rounded text-[13px] border border-[var(--border-strong)]">
                <div className="text-[10px] uppercase tracking-wide text-[var(--text-faint)] mb-1">
                  {c.kind === "ai_review" ? "🤖 autonomous reviewer" : "human"}
                </div>
                <Markdown text={c.body} className="leading-relaxed" />
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="mt-6 text-[13px] text-[var(--text-dim)]">
        {aiComments.length} AI finding{aiComments.length === 1 ? "" : "s"} · {humanComments.length} human comment{humanComments.length === 1 ? "" : "s"}
      </div>
    </div>
  );
}

function PreviewStatus({ status, adapter }: { status: string; adapter: string }) {
  const map: Record<string, string> = {
    queued: "text-[var(--text-faint)]",
    building: "text-[var(--yellow)]",
    running: "text-[var(--green)]",
    succeeded: "text-[var(--green)]",
    failed: "text-[var(--red)]",
    exited: "text-[var(--text-faint)]",
  };
  return (
    <span className={`text-xs ${map[status] ?? ""}`}>
      {status === "building" ? "⟳" : status === "running" ? "●" : status === "succeeded" ? "✓" : status === "failed" ? "✕" : "○"} {status} ({adapter})
    </span>
  );
}

function DiffFileCard({ file, comments, org, repo, number }: {
  file: import("@forge/shared").DiffFile;
  comments: CommentRow[];
  org: string; repo: string; number: number;
}) {
  const fileComments = comments.filter((c) => c.path === file.newPath || c.path === file.oldPath);
  return (
    <div className="card overflow-hidden">
      <div className="px-4 py-2 border-b flex items-center gap-2 text-[13px]">
        <span className="mono">{file.path}</span>
        <span className="text-xs text-[var(--green)]">+{file.additions}</span>
        <span className="text-xs text-[var(--red)]">−{file.deletions}</span>
        <span className="flex-1" />
        <span className="text-[10px] uppercase tracking-wide text-[var(--text-faint)]">{file.status}</span>
      </div>
      {file.isBinary ? (
        <div className="px-4 py-6 text-center text-[var(--text-dim)] text-[13px]">Binary file</div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-[12.5px] mono" style={{ borderCollapse: "collapse" }}>
            <tbody>
              {file.hunks.map((h, hi) => (
                <HunkBlock key={hi} hunk={h} fileComments={fileComments} org={org} repo={repo} number={number} filePath={file.newPath ?? file.oldPath ?? ""} />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function HunkBlock({ hunk, fileComments, org, repo, number, filePath }: {
  hunk: import("@forge/shared").DiffHunk;
  fileComments: Array<CommentRow>;
  org: string; repo: string; number: number; filePath: string;
}) {
  return (
    <>
      <tr>
        <td colSpan={3} className="px-4 py-1 text-[11px] text-[var(--text-faint)] bg-[var(--bg-hover)] mono border-y">
          @@ -{hunk.oldStart},{hunk.oldLines} +{hunk.newStart},{hunk.newLines} @@
        </td>
      </tr>
      {hunk.lines.map((l, li) => {
        const lineComments = l.newLine !== null
          ? fileComments.filter((c) => c.side === "new" && c.line === l.newLine)
          : [];
        const bg = l.type === "add" ? "color-mix(in srgb, var(--green) 10%, var(--bg))" : l.type === "remove" ? "color-mix(in srgb, var(--red) 10%, var(--bg))" : "transparent";
        const marker = l.type === "add" ? "+" : l.type === "remove" ? "−" : " ";
        return (
          <tr key={li} style={{ background: bg }}>
            <td className="pl-4 pr-2 text-[var(--text-faint)] select-none w-10 text-right align-top">{l.oldLine ?? ""}</td>
            <td className="px-1 text-[var(--text-faint)] select-none w-10 text-right align-top border-r">{l.newLine ?? ""}</td>
            <td className="pl-3 pr-4 whitespace-pre-wrap break-all align-top" style={{ width: "99%" }}>
              <span className={l.type === "add" ? "text-[var(--green)]" : l.type === "remove" ? "text-[var(--red)]" : ""}>{marker} </span>
              {l.content}
              {l.newLine !== null && (
                <DiffCommentBox
                  org={org}
                  repo={repo}
                  number={number}
                  path={filePath}
                  line={l.newLine}
                  side="new"
                  existingCommentIds={lineComments.map((comment) => comment.id)}
                />
              )}
              {lineComments.map((c) => (
                <div key={c.id} className={`my-1.5 p-2.5 rounded text-[12px] mono border ${
                  c.resolvedAt ? "border-[var(--border-strong)] opacity-60" :
                  c.severity === "critical" ? "border-[var(--red)] bg-[color-mix(in_srgb,var(--red)_6%,transparent)]" :
                  c.severity === "warning" ? "border-[var(--yellow)] bg-[color-mix(in_srgb,var(--yellow)_6%,transparent)]" :
                  "border-[var(--border-strong)]"
                }`}>
                  <div className="text-[10px] uppercase tracking-wide text-[var(--text-faint)] mb-1 flex items-center gap-2">
                    <span>
                    {c.kind === "ai_review" ? "🤖 autonomous reviewer" : "human"}
                    {c.authorHandle ? ` · ${c.authorHandle}` : ""} {c.severity ? `· ${c.severity}` : ""}
                    {c.resolvedAt ? " · ✓ resolved" : ""}
                    </span>
                    <span className="flex-1" />
                    {c.kind !== "ai_review" && (
                      <ThreadResolveButton org={org} repo={repo} number={number} rootId={c.id} resolved={c.resolvedAt !== null} />
                    )}
                  </div>
                  <Markdown text={c.body} className="text-[13px] leading-relaxed" />
                  <div className="mt-1.5">
                    {repliesFor(fileComments, c.id).map((rc) => (
                      <div key={rc.id} className="mt-1.5 pl-3 border-l-2 border-[var(--border-strong)]">
                        <div className="text-[10px] uppercase tracking-wide text-[var(--text-faint)] mb-0.5">
                          {rc.authorHandle ?? "human"} replied
                        </div>
                        <Markdown text={rc.body} className="text-[12.5px] leading-relaxed" />
                      </div>
                    ))}
                    <DiffCommentBox org={org} repo={repo} number={number} inReplyTo={c.id} />
                  </div>
                </div>
              ))}
            </td>
          </tr>
        );
      })}
      <tr>
        <td colSpan={3} className="h-1 bg-[var(--bg-hover)]" />
      </tr>
    </>
  );
}

interface CommentRow {
  id: number;
  path: string | null;
  line: number | null;
  side: string | null;
  body: string;
  kind: string;
  severity: string | null;
  inReplyTo: number | null;
  authorHandle: string | null;
  resolvedAt: Date | null;
}

function repliesFor(comments: CommentRow[], parentId: number): CommentRow[] {
  return comments.filter((c) => c.inReplyTo === parentId);
}
