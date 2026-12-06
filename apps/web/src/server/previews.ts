import { and, eq, inArray } from "drizzle-orm";
import { db, previews, type DbSession } from "@forge/db";

/** Stop active preview builds and runtimes after a pull request closes or merges. */
export async function stopPullRequestPreviews(prId: number, database: DbSession = db): Promise<void> {
  const active = await database.select({ id: previews.id, status: previews.status })
    .from(previews)
    .where(and(eq(previews.prId, prId), inArray(previews.status, ["building", "running"])));
  if (active.length === 0) return;

  const { dockerSandboxAvailable, stopDockerPreview } = await import("@forge/sandbox");
  if (await dockerSandboxAvailable()) {
    await Promise.all(active.map(({ id }) => stopDockerPreview(id)));
  }

  for (const preview of active) {
    await database.update(previews).set({
      status: preview.status === "building" ? "failed" : "exited",
      url: null,
      expiresAt: null,
      finishedAt: new Date(),
    }).where(eq(previews.id, preview.id));
  }
}
