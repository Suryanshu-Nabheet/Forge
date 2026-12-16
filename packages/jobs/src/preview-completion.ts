import { eq } from "drizzle-orm";
import { db, pullRequests, previews, type DbSession } from "@forge/db";

/** Publish a preview only while its PR still points at the commit it built. */
export async function finalizePreviewBuild(input: {
  previewId: number;
  prId: number;
  commitSha: string;
  status: "failed" | "running" | "succeeded";
  exitCode?: number | null;
  durationMs?: number;
  adapter?: "docker" | "process";
  url?: string | null;
  expiresAt?: Date | null;
}, database: DbSession = db): Promise<boolean> {
  return database.transaction(async (tx) => {
    // The row lock serializes this decision with post-receive updates to headSha.
    const [pr] = await tx.select({ status: pullRequests.status, headSha: pullRequests.headSha })
      .from(pullRequests).where(eq(pullRequests.id, input.prId)).for("update").limit(1);
    const current = pr?.status === "open" && pr.headSha === input.commitSha;
    await tx.update(previews).set({
      status: current ? input.status : "exited",
      exitCode: current ? input.exitCode ?? null : null,
      durationMs: current ? input.durationMs ?? null : null,
      finishedAt: new Date(),
      adapter: current ? input.adapter : undefined,
      url: current ? input.url ?? null : null,
      expiresAt: current ? input.expiresAt ?? null : null,
    }).where(eq(previews.id, input.previewId));
    return current;
  });
}
