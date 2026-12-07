// GET/POST /api/pats — personal access token management (session-scoped).

import { NextResponse } from "next/server";
import { db, personalAccessTokens, createPat, revokePat, recordAudit } from "@forge/db";
import { and, desc, eq, isNull } from "drizzle-orm";
import { requireUser, unauthorized } from "@/server/session";
import { readJsonObject } from "@/server/request-json";

export async function GET() {
  const user = await requireUser();
  if (!user) return unauthorized();
  const rows = await db
    .select({
      id: personalAccessTokens.id,
      name: personalAccessTokens.name,
      prefix: personalAccessTokens.prefix,
      scopes: personalAccessTokens.scopes,
      createdAt: personalAccessTokens.createdAt,
      lastUsedAt: personalAccessTokens.lastUsedAt,
      expiresAt: personalAccessTokens.expiresAt,
    })
    .from(personalAccessTokens)
    .where(and(eq(personalAccessTokens.userId, user.id), isNull(personalAccessTokens.revokedAt)))
    .orderBy(desc(personalAccessTokens.id));
  return NextResponse.json({ pats: rows });
}

export async function POST(req: Request) {
  const user = await requireUser();
  if (!user) return unauthorized();
  const parsed = await readJsonObject(req);
  if (!parsed.ok) {
    const message = parsed.status === 413 ? "request body too large" : "invalid JSON request body";
    return NextResponse.json({ error: message }, { status: parsed.status });
  }
  const body = parsed.payload;
  if (body.name !== undefined && typeof body.name !== "string") {
    return NextResponse.json({ error: "name must be a string" }, { status: 400 });
  }
  const name = (body.name ?? "").trim();
  if (!name) return NextResponse.json({ error: "name required" }, { status: 400 });
  const scopes = Array.isArray(body.scopes) && body.scopes.length > 0
    ? body.scopes.filter((s) => s === "repo:read" || s === "repo:write")
    : ["repo:read"];
  const { token, record } = await createPat(user.id, name, scopes);
  await recordAudit({ actorId: user.id, actorHandle: user.handle, action: "pat.create", targetType: "pat", targetId: String(record.id), data: { name, scopes } });
  return NextResponse.json({ token });
}

export async function DELETE(req: Request) {
  const user = await requireUser();
  if (!user) return unauthorized();
  const body = (await req.json().catch(() => ({}))) as { id?: number };
  if (!body.id || !Number.isInteger(body.id)) {
    return NextResponse.json({ error: "id required" }, { status: 400 });
  }
  await revokePat(user.id, body.id);
  await recordAudit({ actorId: user.id, actorHandle: user.handle, action: "pat.revoke", targetType: "pat", targetId: String(body.id) });
  return NextResponse.json({ ok: true });
}
