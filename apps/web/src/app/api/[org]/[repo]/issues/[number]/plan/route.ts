// POST /org/repo/issues/:number/plan — enqueue the AI plan-drafting job.

import { NextResponse } from "next/server";
import { requireWritableRepo } from "@/server/authz";
import { and, eq } from "drizzle-orm";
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
  const usage = await consumeAiUsage(user.id, estimatedTokens);
  if (!usage.allowed) return aiUsageLimitResponse(usage);

  await db.update(intents).set({ planState: "drafting", planError: null }).where(eq(intents.id, intent.id));
  let jobId: number;
  try {
    jobId = await enqueue("intent_plan", { repoId: r.repoId, intentId: intent.id });
  } catch (error) {
    await db.update(intents).set({ planState: "failed", planError: "The plan could not be queued. Please try again." }).where(eq(intents.id, intent.id));
    console.error("[plan] enqueue failed:", error);
    return NextResponse.json({ error: "the plan could not be queued; please try again" }, { status: 503 });
  }

  return NextResponse.json({ queued: true, jobId });
}
