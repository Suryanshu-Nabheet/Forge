// POST /org/repo/issues/:number/plan — enqueue the AI plan-drafting job.

import { NextResponse } from "next/server";
import { requireWritableRepo } from "@/server/authz";
import { and, eq, sql } from "drizzle-orm";
import { db, intents } from "@forge/db";
import { enqueue } from "@forge/jobs";
import { aiMode } from "@forge/ai";
import { consumeAiUsage } from "@forge/db";
import { aiUsageLimitResponse, estimateAiTokens } from "@/server/ai-usage";

export async function POST(_req: Request, { params }: { params: Promise<{ org: string; repo: string; number: string }> }) {
  const { org, repo, number } = await params;
  const num = Number(number);

  const gate = await requireWritableRepo(org, repo);
  if (!gate.ok) return gate.response;
  const r = gate.repo;
  const user = gate.user;

  const intentRows = await db
    .select({ id: intents.id, title: intents.title, description: intents.description })
    .from(intents)
    .where(and(eq(intents.repoId, r.repoId), eq(intents.number, num)))
    .limit(1);
  const intent = intentRows[0];
  if (!intent) return NextResponse.json({ error: "intent not found" }, { status: 404 });
  if (intent.title.length > 300 || (intent.description?.length ?? 0) > 12_000) {
    return NextResponse.json({ error: "intent title must be at most 300 characters and description at most 12,000 characters to draft a plan" }, { status: 400 });
  }

  const text = `${intent.title}\n${intent.description ?? ""}`;
  const estimatedTokens = estimateAiTokens(text) + (aiMode() === "claude"
    ? estimateAiTokens("x".repeat(30 * 800)) + 3_000
    : 0);
  // Claim the draft atomically so simultaneous requests cannot enqueue two
  // workers for the same issue (and charge usage for a rejected duplicate).
  let result: Awaited<ReturnType<typeof enqueuePlan>>;
  try {
    result = await enqueuePlan(r.repoId, intent.id, user.id, estimatedTokens);
  } catch (error) {
    console.error("[plan] plan admission failed:", error);
    return NextResponse.json({ error: "the plan could not be queued; please try again" }, { status: 503 });
  }
  if (result.kind === "duplicate") {
    return NextResponse.json({ error: "a plan is already being drafted; wait for it to finish before retrying" }, { status: 409 });
  }
  if (result.kind === "missing") return NextResponse.json({ error: "intent not found" }, { status: 404 });
  if (result.kind === "limited") return aiUsageLimitResponse(result.usage);
  return NextResponse.json({ queued: true, jobId: result.jobId });
}

async function enqueuePlan(repoId: number, intentId: number, userId: number, estimatedTokens: number) {
  return db.transaction(async (tx) => {
    const current = (await tx.select({ planState: intents.planState, planError: intents.planError })
      .from(intents)
      .where(eq(intents.id, intentId))
      .for("update")
      .limit(1))[0];
    if (!current) return { kind: "missing" as const };
    const activePlan = await tx.execute(sql`
      SELECT id FROM job_queue
      WHERE queue = 'intent_plan'
        AND payload->>'intentId' = ${String(intentId)}
        AND status IN ('queued', 'active')
      LIMIT 1
    `);
    if (activePlan.rows.length > 0) return { kind: "duplicate" as const };

    await tx.update(intents).set({ planState: "drafting", planError: null }).where(eq(intents.id, intentId));

    const usage = await consumeAiUsage(userId, estimatedTokens, new Date(), tx);
    if (!usage.allowed) {
      await tx.update(intents)
        .set({ planState: current.planState, planError: current.planError })
        .where(eq(intents.id, intentId));
      return { kind: "limited" as const, usage };
    }

    const jobId = await enqueue("intent_plan", { repoId, intentId }, tx);
    return { kind: "queued" as const, jobId };
  });
}
