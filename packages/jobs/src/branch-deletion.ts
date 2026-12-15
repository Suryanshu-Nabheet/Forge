import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { db, withAdvisoryLock, type DbSession } from "@forge/db";
import { activities, auditLog, branches, jobQueue, organizations, repositories } from "@forge/db";
import { listBranchRefs, repoGitDir } from "@forge/git";
import type { JobPayload } from "@forge/shared";
import { parseQueuedJob } from "./queued-job";

export type BranchDeletionRecovery = JobPayload<"branch_delete_reconcile">;

const RECOVERY_QUEUE = "branch_delete_reconcile";
const MAX_RECOVERY_ATTEMPTS = 12;

/** Persist a recovery marker before deleting the Git ref. */
export async function scheduleBranchDeletionRecovery(
  database: DbSession,
  payload: BranchDeletionRecovery,
): Promise<void> {
  const validated = parseQueuedJob(RECOVERY_QUEUE, payload);
  await database.insert(jobQueue).values({
    queue: validated.queue,
    payload: validated.payload,
    maxAttempts: MAX_RECOVERY_ATTEMPTS,
    runAt: new Date(Date.now() + 5_000),
  });
}

/** Reuse an outstanding recovery id when a client retries the same deletion. */
export async function findPendingBranchDeletionRecovery(
  database: DbSession,
  repoId: number,
  branch: string,
  expectedSha: string,
): Promise<string | null> {
  const rows = await database.select({ payload: jobQueue.payload }).from(jobQueue).where(and(
    eq(jobQueue.queue, RECOVERY_QUEUE),
    inArray(jobQueue.status, ["queued", "active", "failed"]),
    sql`${jobQueue.payload}->>'repoId' = ${String(repoId)}`,
    sql`${jobQueue.payload}->>'branch' = ${branch}`,
    sql`${jobQueue.payload}->>'expectedSha' = ${expectedSha}`,
  )).orderBy(desc(jobQueue.id)).limit(1);
  const recoveryId = rows[0]?.payload.recoveryId;
  return typeof recoveryId === "string" ? recoveryId : null;
}

/** Commit branch metadata, activity, audit, and recovery-job completion together. */
export async function recordBranchDeletion(
  database: DbSession,
  payload: BranchDeletionRecovery,
): Promise<void> {
  const targetId = `${payload.org}/${payload.repo}@${payload.branch}`;
  await database.transaction(async (tx) => {
    const alreadyRecorded = await tx.select({ id: auditLog.id }).from(auditLog).where(and(
      eq(auditLog.action, "branch.delete"),
      eq(auditLog.targetId, targetId),
      sql`${auditLog.data}->>'recoveryId' = ${payload.recoveryId}`,
    )).limit(1);
    if (alreadyRecorded.length === 0) {
      await tx.delete(branches).where(and(
        eq(branches.repoId, payload.repoId),
        eq(branches.name, payload.branch),
      ));
      await tx.insert(activities).values({
        repoId: payload.repoId,
        userId: payload.actorId,
        type: "branch_deleted",
        data: { branch: payload.branch, recoveryId: payload.recoveryId },
      });
      await tx.insert(auditLog).values({
        actorId: payload.actorId,
        actorHandle: payload.actorHandle,
        action: "branch.delete",
        targetType: "branch",
        targetId,
        data: { recoveryId: payload.recoveryId },
      });
    }
    // A queued recovery can finish synchronously with the request. If a
    // worker already claimed it, the recovery id above makes that run a no-op.
    await tx.update(jobQueue).set({
      status: "done",
      error: null,
      result: { ok: true, recovered: true },
      lockedAt: null,
      lockedBy: null,
      updatedAt: new Date(),
    }).where(and(
      eq(jobQueue.queue, RECOVERY_QUEUE),
      inArray(jobQueue.status, ["queued", "failed"]),
      sql`${jobQueue.payload}->>'recoveryId' = ${payload.recoveryId}`,
    ));
  });
}

/** Finish a Git deletion whose request process could not commit its metadata. */
export async function recoverBranchDeletion(recovery: BranchDeletionRecovery): Promise<Record<string, unknown>> {
  const repoRows = await db.select({ repoId: repositories.id }).from(repositories)
    .innerJoin(organizations, eq(organizations.id, repositories.orgId))
    .where(and(
      eq(repositories.id, recovery.repoId),
      eq(organizations.slug, recovery.org),
      eq(repositories.name, recovery.repo),
    )).limit(1);
  if (!repoRows[0]) return { recovered: false, skipped: "repository was removed" };

  return withAdvisoryLock(recovery.repoId, `branch:${recovery.branch}`, async (session) => {
    const refs = await listBranchRefs(repoGitDir(recovery.org, recovery.repo));
    if (refs.some((ref) => ref.name === recovery.branch)) {
      return { recovered: false, skipped: "branch still exists" };
    }
    await recordBranchDeletion(session, recovery);
    return { recovered: true };
  });
}

export function parseBranchDeletionRecovery(payload: unknown): BranchDeletionRecovery {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("invalid branch deletion recovery payload");
  }
  const record = payload as Record<string, unknown>;
  const { repoId, org, repo, branch, expectedSha, actorId, actorHandle, recoveryId } = record;
  if (typeof repoId !== "number" || !Number.isSafeInteger(repoId) || repoId <= 0
    || typeof org !== "string" || !/^[a-z0-9][a-z0-9-]{0,38}$/.test(org)
    || typeof repo !== "string" || !/^[a-z0-9][a-z0-9_.-]{0,99}$/.test(repo)
    || typeof branch !== "string" || !branch
    || typeof expectedSha !== "string" || !/^(?:[a-f\d]{40}|[a-f\d]{64})$/i.test(expectedSha)
    || typeof actorId !== "number" || !Number.isSafeInteger(actorId) || actorId <= 0
    || typeof actorHandle !== "string" || !actorHandle
    || typeof recoveryId !== "string" || !recoveryId) {
    throw new Error("invalid branch deletion recovery payload");
  }
  return { repoId, org, repo, branch, expectedSha, actorId, actorHandle, recoveryId };
}
