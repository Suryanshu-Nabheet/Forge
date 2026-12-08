import { findVisibleRepo, canWriteRepo } from "@/server/authz";
import { currentUser } from "@/server/session";
import { getIntent, intentLinksFor } from "@/server/api";
import { db, intents, pullRequests, reviewComments, users, intentAssignees } from "@forge/db";
import { and, asc, desc, eq, gt, lt } from "drizzle-orm";
import Link from "next/link";
import { PlanActionsClient } from "@/components/PlanActionsClient";
import { IntentSidebar } from "@/components/IntentSidebar";
import { IntentDiscussion, type IntentComment } from "@/components/IntentDiscussion";
import { IntentStatusPill } from "@/components/IntentStatusPill";
import { IntentDescriptionView, IntentTitleView } from "@/components/IntentDetailsView";
import { ChevronLeft, ChevronRight, GitBranch, GitPullRequest, Sparkles } from "lucide-react";

export const dynamic = "force-dynamic";

export default async function IntentPage({ params }: { params: Promise<{ org: string; repo: string; number: string }> }) {
  const { org, repo, number } = await params;
  const num = Number(number);
  const info = await findVisibleRepo(org, repo);
  if (!info) return <div className="text-[var(--text-dim)]">not found</div>;
  const intent = await getIntent(info.repoId, num);
  if (!intent) return <div className="text-[var(--text-dim)]">Issue #{num} not found</div>;
  const [previousIntent, nextIntent] = await Promise.all([
    db.select({ number: intents.number, title: intents.title })
      .from(intents)
      .where(and(eq(intents.repoId, info.repoId), lt(intents.number, intent.number)))
      .orderBy(desc(intents.number))
      .limit(1)
      .then((rows) => rows[0]),
    db.select({ number: intents.number, title: intents.title })
      .from(intents)
      .where(and(eq(intents.repoId, info.repoId), gt(intents.number, intent.number)))
      .orderBy(asc(intents.number))
      .limit(1)
      .then((rows) => rows[0]),
  ]);
  const links = await intentLinksFor(intent.id);
  const user = await currentUser();
  const canEdit = user ? await canWriteRepo(info.orgId, user.id) : false;
  const author = intent.authorId
    ? (await db.select({ handle: users.handle, name: users.name }).from(users).where(eq(users.id, intent.authorId)).limit(1))[0]
    : undefined;
  const assigneeRows = await db
    .select({ handle: users.handle })
    .from(intentAssignees)
    .innerJoin(users, eq(users.id, intentAssignees.userId))
    .where(eq(intentAssignees.intentId, intent.id));
  const assigneeHandles = assigneeRows.map((a) => a.handle);

  const commentRows = await db
    .select({
      id: reviewComments.id,
      body: reviewComments.body,
      inReplyTo: reviewComments.inReplyTo,
      authorHandle: users.handle,
      authorName: users.name,
      createdAt: reviewComments.createdAt,
    })
    .from(reviewComments)
    .leftJoin(users, eq(users.id, reviewComments.authorId))
    .where(eq(reviewComments.intentId, intent.id))
    .orderBy(reviewComments.id);
  const intentComments: IntentComment[] = commentRows.map((c) => ({
    ...c,
    createdAt: c.createdAt.toISOString(),
  }));
  const linkedPrRow = intent.linkedPrId
    ? (await db.select().from(pullRequests).where(eq(pullRequests.id, intent.linkedPrId)).limit(1))[0]
    : null;
  const createdAt = intent.createdAt.toISOString();
  const createdAtLabel = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(intent.createdAt);

  return (
    <div className="intent-detail-layout max-w-5xl grid grid-cols-1 lg:grid-cols-3 gap-5">
      <div className="lg:col-span-2" key={`${org}/${repo}/${intent.id}`}>
      <header className="intent-detail-header">
        <div className="intent-detail-breadcrumb-row">
          <Link className="intent-detail-back" href={`/${org}/${repo}/issues`}>Issues <span aria-hidden="true">/</span> #{intent.number}</Link>
          {(previousIntent || nextIntent) && (
            <nav aria-label="Issue navigation" className="intent-adjacent-navigation">
              {previousIntent && (
                <Link
                  href={`/${org}/${repo}/issues/${previousIntent.number}`}
                  rel="prev"
                  aria-label={`Previous issue: #${previousIntent.number} ${previousIntent.title}`}
                  title={previousIntent.title}
                >
                  <ChevronLeft size={14} aria-hidden="true" /><span>Previous</span><strong>#{previousIntent.number}</strong>
                </Link>
              )}
              {nextIntent && (
                <Link
                  href={`/${org}/${repo}/issues/${nextIntent.number}`}
                  rel="next"
                  aria-label={`Next issue: #${nextIntent.number} ${nextIntent.title}`}
                  title={nextIntent.title}
                >
                  <span>Next</span><strong>#{nextIntent.number}</strong><ChevronRight size={14} aria-hidden="true" />
                </Link>
              )}
            </nav>
          )}
        </div>
        <IntentTitleView
          key={`${org}/${repo}/${intent.id}`}
          org={org}
          repo={repo}
          number={intent.number}
          title={intent.title}
          description={intent.description ?? ""}
        />
        <div className="intent-detail-opened">
          <IntentStatusPill
            key={`${org}/${repo}/${intent.id}`}
            org={org}
            repo={repo}
            number={intent.number}
            status={intent.status}
            statusVersion={intent.updatedAt.toISOString()}
          />
          <span className="intent-detail-kind">{kindLabel(intent.kind)}</span>
          <span className="intent-detail-author">Opened by {author?.handle
            ? <a href={`/u/${author.handle}`}>{author.name || `@${author.handle}`}</a>
            : <strong>Deleted user</strong>} on <time dateTime={createdAt}>{createdAtLabel}</time></span>
        </div>
        {(intent.branchName || linkedPrRow || intent.triageMode) && (
          <div className="intent-detail-context">
            {intent.branchName && <span><GitBranch size={12} aria-hidden="true" /><code>{intent.branchName}</code></span>}
            {linkedPrRow && <a href={`/${org}/${repo}/pulls/${linkedPrRow.number}`}><GitPullRequest size={12} aria-hidden="true" />PR #{linkedPrRow.number}</a>}
            {intent.triageMode && <span title="How Forge selected issue labels"><Sparkles size={12} aria-hidden="true" />{intent.triageMode === "heuristic" ? "Auto-labeled" : intent.triageMode === "manual" ? "Labels selected manually" : "No label suggestions"}</span>}
          </div>
        )}
        {assigneeHandles.length > 0 && (
          <p className="intent-detail-assignees">Assigned to {assigneeHandles.map((handle, index) => (
            <span key={handle}>{index > 0 && ", "}<a href={`/u/${handle}`}>@{handle}</a></span>
          ))}</p>
        )}
      </header>

      <IntentDescriptionView
        key={`${org}/${repo}/${intent.id}`}
        org={org}
        repo={repo}
        number={intent.number}
        title={intent.title}
        description={intent.description ?? ""}
        authorName={author?.name ?? author?.handle ?? "Deleted user"}
        kind={kindLabel(intent.kind)}
      />

      {/* AI plan */}
      <div className="mb-4">
        <div className="intent-plan-header mb-2">
          <h2 className="text-base font-semibold">Implementation plan</h2>
          <PlanActions key={`${org}/${repo}/${intent.id}`} org={org} repo={repo} number={num} hasPlan={intent.planState === "ready"} planState={intent.planState} />
        </div>
        {intent.planState === "drafting" && (
          <div className="card p-4 text-[13px] text-[var(--yellow)]">⟳ Drafting plan… (background worker running)</div>
        )}
        {intent.planState === "failed" && intent.planError && (
          <div className="card p-4 text-[13px] text-[var(--red)]" role="status">{intent.planError}</div>
        )}
        {intent.plan && (
          <div className="card p-4 text-[13px] space-y-3">
            <p className="text-[var(--text-dim)]">{intent.plan.overview}</p>
            {intent.plan.filesToCreate.length > 0 && (
              <div>
                <div className="text-xs uppercase tracking-wide text-[var(--text-faint)] mb-1">Files to create</div>
                {intent.plan.filesToCreate.map((f) => (
                  <div key={f.path} className="mono text-[12.5px]">+ {f.path} <span className="text-[var(--text-faint)]">— {f.purpose}</span></div>
                ))}
              </div>
            )}
            {intent.plan.filesToModify.length > 0 && (
              <div>
                <div className="text-xs uppercase tracking-wide text-[var(--text-faint)] mb-1">Files to modify</div>
                {intent.plan.filesToModify.map((f) => (
                  <div key={f.path} className="mono text-[12.5px]">~ {f.path} <span className="text-[var(--text-faint)]">— {f.purpose}</span></div>
                ))}
              </div>
            )}
            <div>
              <div className="text-xs uppercase tracking-wide text-[var(--text-faint)] mb-1">Steps</div>
              <ol className="list-decimal ml-5 space-y-1">
                {intent.plan.steps.map((s, i) => <li key={i}>{s}</li>)}
              </ol>
            </div>
            <div>
              <div className="text-xs uppercase tracking-wide text-[var(--text-faint)] mb-1">Acceptance criteria</div>
              <ul className="list-disc ml-5 space-y-1">
                {intent.plan.acceptanceCriteria.map((a, i) => <li key={i}>{a}</li>)}
              </ul>
            </div>
          </div>
        )}
        {!intent.plan && intent.planState !== "drafting" && (
          <div className="card p-4 text-[13px] text-[var(--text-dim)]">No plan yet — click “Draft implementation plan”.</div>
        )}
      </div>

      {/* links */}
      {links.length > 0 && (
        <div className="card p-4">
          <h2 className="text-sm font-semibold mb-2">Spec ↔ code lineage</h2>
          {links.map((l) => (
            <div key={l.id} className="text-[13px] mono">
              <span className="text-[var(--text-faint)]">{l.kind}</span> {l.value.slice(0, 12)}
              {l.kind === "pr" && <> — <a className="text-[var(--accent)]" href={`/${org}/${repo}/pulls/${l.value}`}>PR #{l.value}</a></>}
            </div>
          ))}
        </div>
      )}
        <IntentDiscussion
          key={`${org}/${repo}/${intent.id}`}
          org={org}
          repo={repo}
          number={intent.number}
          initial={intentComments}
          canComment={canEdit}
          signInHref={!user ? `/login?next=${encodeURIComponent(`/${org}/${repo}/issues/${num}`)}` : undefined}
        />
      </div>
      {canEdit && (
        <aside className="lg:col-span-1 space-y-4">
          <IntentSidebar
            key={`${org}/${repo}/${intent.id}`}
            org={org}
            repo={repo}
            number={intent.number}
            status={intent.status}
            statusVersion={intent.updatedAt.toISOString()}
            labels={intent.labels}
            title={intent.title}
            description={intent.description ?? ""}
            assignees={assigneeHandles}
          />
        </aside>
      )}
    </div>
  );
}

function PlanActions({ org, repo, number, hasPlan, planState }: {
  org: string; repo: string; number: number; hasPlan: boolean; planState: string | null;
}) {
  return <PlanActionsClient org={org} repo={repo} number={number} hasPlan={hasPlan} planState={planState} />;
}

function kindLabel(kind: string): string {
  return kind === "spec" ? "Spec" : kind === "intent" ? "Intent" : "Issue";
}
