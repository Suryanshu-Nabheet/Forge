// POST /api/auth/register — create account + session.

import { NextResponse } from "next/server";
import { registerUser, createSession, recordAudit } from "@forge/db";
import { readAuthPayload } from "@/server/auth-input";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const HANDLE_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,38}$/;

export async function POST(req: Request) {
  const parsed = await readAuthPayload(req);
  if (!parsed.ok) {
    const message = parsed.status === 413 ? "request body too large" : "invalid JSON request body";
    return NextResponse.json({ error: message }, { status: parsed.status });
  }
  const { email: rawEmail, name: rawName, handle: rawHandle, password } = parsed.payload;
  if (typeof rawEmail !== "string" || typeof rawName !== "string" || typeof rawHandle !== "string" || typeof password !== "string") {
    return NextResponse.json({ error: "email, name, handle, and password must be strings" }, { status: 400 });
  }
  const email = rawEmail.trim().toLowerCase();
  const name = rawName.trim();
  const handle = rawHandle.trim().toLowerCase();

  if (email.length > 320 || !EMAIL_RE.test(email)) return NextResponse.json({ error: "valid email required" }, { status: 400 });
  if (!HANDLE_RE.test(handle)) return NextResponse.json({ error: "handle: 1-39 chars, letters/digits/-_" }, { status: 400 });
  if (!name || name.length > 100) return NextResponse.json({ error: "name must be 1-100 characters" }, { status: 400 });
  if (password.length < 8) return NextResponse.json({ error: "password must be at least 8 characters" }, { status: 400 });
  if (password.length > 1024) return NextResponse.json({ error: "password must be at most 1024 characters" }, { status: 400 });

  try {
    const user = await registerUser(email, name, handle, password);
    const token = await createSession(user.id);
    await recordAudit({ actorId: user.id, actorHandle: user.handle, action: "auth.register", targetType: "account", targetId: user.handle });
    const res = NextResponse.json({ ok: true, user });
    res.cookies.set("forge_session", token, { httpOnly: true, sameSite: "lax", path: "/", maxAge: 30 * 86400 });
    return res;
  } catch (err) {
    const msg = err instanceof Error && err.message.includes("unique") ? "email or handle already taken" : "registration failed";
    return NextResponse.json({ error: msg }, { status: 409 });
  }
}
