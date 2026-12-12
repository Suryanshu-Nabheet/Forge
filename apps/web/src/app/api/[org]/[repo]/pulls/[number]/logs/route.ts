import { NextResponse } from "next/server";
import { findVisibleRepo } from "@/server/authz";
import { getPr, prJobEventPage } from "@/server/api";

export const dynamic = "force-dynamic";

export async function GET(
  request: Request,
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

  const beforeValue = new URL(request.url).searchParams.get("before");
  const before = beforeValue === null ? undefined : Number(beforeValue);
  if (beforeValue !== null && (!Number.isSafeInteger(before) || (before ?? 0) < 1)) {
    return NextResponse.json({ error: "before must be a positive event ID" }, { status: 400 });
  }

  const page = await prJobEventPage(pr.id, before);
  return NextResponse.json(
    { events: page.events, hasOlder: page.hasMore, before: page.before },
    { headers: { "Cache-Control": "private, no-store" } },
  );
}
