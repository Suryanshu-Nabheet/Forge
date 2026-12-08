// GET /api/audit — recent audit events (observability surface).
// Scoping: any authenticated user sees events performed by themselves.
// (Org- or platform-level scoping can be layered on without a schema change.)

import { NextResponse } from "next/server";
import { db, auditLog } from "@forge/db";
import { and, asc, desc, eq, gt, lt } from "drizzle-orm";
import { requireUser, unauthorized } from "@/server/session";

const DEFAULT_PAGE_SIZE = 200;

export async function GET(request: Request) {
  const user = await requireUser();
  if (!user) return unauthorized();

  const params = new URL(request.url).searchParams;
  const beforeValue = params.get("before");
  const afterValue = params.get("after");
  const limitValue = params.get("limit");
  const before = parsePositiveInteger(beforeValue);
  const after = parsePositiveInteger(afterValue);
  const requestedLimit = limitValue === null ? DEFAULT_PAGE_SIZE : parsePositiveInteger(limitValue);
  if (
    params.getAll("before").length > 1
    || params.getAll("after").length > 1
    || params.getAll("limit").length > 1
    || (beforeValue !== null && before === undefined)
    || (afterValue !== null && after === undefined)
    || (before !== undefined && after !== undefined)
    || requestedLimit === undefined
    || requestedLimit > DEFAULT_PAGE_SIZE
  ) {
    return NextResponse.json({ error: "Invalid audit pagination parameters." }, { status: 400 });
  }

  const direction = after !== undefined ? "newer" : before !== undefined ? "older" : "latest";
  const cursorWhere = direction === "newer" ? gt(auditLog.id, after!)
    : direction === "older" ? lt(auditLog.id, before!)
      : undefined;
  // Scope and cursor in SQL before limiting so account history never leaks and
  // older events remain reachable even when other users have newer events.
  const rows = await db
    .select({
      id: auditLog.id,
      actorId: auditLog.actorId,
      actorHandle: auditLog.actorHandle,
      action: auditLog.action,
      targetType: auditLog.targetType,
      targetId: auditLog.targetId,
      ip: auditLog.ip,
      data: auditLog.data,
      createdAt: auditLog.createdAt,
    })
    .from(auditLog)
    .where(and(eq(auditLog.actorId, user.id), cursorWhere))
    .orderBy(direction === "newer" ? asc(auditLog.id) : desc(auditLog.id))
    .limit(requestedLimit! + 1);

  const hasExtra = rows.length > requestedLimit!;
  const audit = rows.slice(0, requestedLimit!);
  if (direction === "newer") audit.reverse();

  return NextResponse.json({
    audit,
    pageInfo: {
      hasOlder: direction === "newer" ? after !== undefined : hasExtra,
      hasNewer: direction === "older" ? before !== undefined : direction === "newer" && hasExtra,
      olderCursor: audit.at(-1)?.id ?? null,
      newerCursor: audit[0]?.id ?? null,
    },
  });
}

function parsePositiveInteger(value: string | null): number | undefined {
  if (value === null || !/^\d+$/.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}
