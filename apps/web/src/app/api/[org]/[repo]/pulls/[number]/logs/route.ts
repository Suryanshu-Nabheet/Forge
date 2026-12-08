import { NextResponse } from "next/server";
import { findVisibleRepo } from "@/server/authz";
import { getPr, prJobEvents } from "@/server/api";

export const dynamic = "force-dynamic";

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ org: string; repo: string; number: string }> },
) {
  const { org, repo, number } = await params;
  const prNumber = Number(number);
  if (!Number.isSafeInteger(prNumber) || prNumber < 1) {
    return NextResponse.json({ error: "pull request not found" }, { status: 404 });
  }

  const visibleRepo = await findVisibleRepo(org, repo);
  if (!visibleRepo) return NextResponse.json({ error: "pull request not found" }, { status: 404 });

  const pr = await getPr(visibleRepo.repoId, prNumber);
  if (!pr) return NextResponse.json({ error: "pull request not found" }, { status: 404 });

  const events = await prJobEvents(pr.id);
  return NextResponse.json(
    { events: events.map(({ id, level, message }) => ({ id, level, message })) },
    { headers: { "Cache-Control": "private, no-store" } },
  );
}
