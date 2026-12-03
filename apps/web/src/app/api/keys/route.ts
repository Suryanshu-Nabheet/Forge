// GET/POST /api/keys — SSH key management (session-scoped).

import { NextResponse } from "next/server";
import { listSshKeys, addSshKey, deleteSshKey, recordAudit } from "@forge/db";
import { requireUser, unauthorized } from "@/server/session";

export async function GET() {
  const user = await requireUser();
  if (!user) return unauthorized();
  const keys = await listSshKeys(user.id);
  return NextResponse.json({ keys });
}

export async function POST(req: Request) {
  const user = await requireUser();
  if (!user) return unauthorized();
  const body = (await req.json()) as { title?: string; publicKey?: string };
  const key = (body.publicKey ?? "").trim();
  if (!key) return NextResponse.json({ error: "publicKey required" }, { status: 400 });
  if (!/^(ssh-(rsa|ed25519)|ecdsa-[a-z0-9-]+) [A-Za-z0-9+/]+=*( .*)?$/.test(key)) {
    return NextResponse.json({ error: "not a valid SSH public key" }, { status: 400 });
  }
  await addSshKey(user.id, body.title?.trim() || "untitled", key);
  await recordAudit({ actorId: user.id, actorHandle: user.handle, action: "ssh_key.add", targetType: "ssh_key", data: { title: body.title ?? "untitled" } });
  return NextResponse.json({ ok: true });
}

export async function DELETE(req: Request) {
  const user = await requireUser();
  if (!user) return unauthorized();
  const body = (await req.json().catch(() => ({}))) as { id?: number };
  if (!body.id || !Number.isInteger(body.id)) {
    return NextResponse.json({ error: "id required" }, { status: 400 });
  }
  await deleteSshKey(user.id, body.id);
  await recordAudit({ actorId: user.id, actorHandle: user.handle, action: "ssh_key.delete", targetType: "ssh_key", targetId: String(body.id) });
  return NextResponse.json({ ok: true });
}
