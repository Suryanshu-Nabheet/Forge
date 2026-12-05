// POST /api/auth/register — create account + session.

import { NextResponse } from "next/server";
import { checkSignupRateLimitAsync, registerUserWithSession } from "@forge/db";
import { readAuthPayload } from "@/server/auth-input";
import { sessionCookieOptions } from "@/server/session-cookie";
import { clientIpFromRequest } from "@/server/client-ip";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const HANDLE_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,38}$/;

function isUniqueConstraintFailure(error: unknown): boolean {
  const seen = new Set<object>();
  let current = error;
  while (typeof current === "object" && current !== null && !seen.has(current)) {
    seen.add(current);
    const candidate = current as { code?: unknown; message?: unknown; cause?: unknown };
    if (candidate.code === "23505") return true;
    if (typeof candidate.message === "string" && /unique|duplicate key/i.test(candidate.message)) return true;
    current = candidate.cause;
  }
  return false;
}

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

  const rateLimit = await checkSignupRateLimitAsync(clientIpFromRequest(req) ?? "unknown");
  if (!rateLimit.allowed) {
    return NextResponse.json(
      { error: "too many signup attempts from this address — wait before trying again" },
      { status: 429, headers: { "Retry-After": String(rateLimit.retryAfterSeconds) } },
    );
  }

  try {
    const { user, token } = await registerUserWithSession(email, name, handle, password);
    const res = NextResponse.json({ ok: true, user });
    res.cookies.set("forge_session", token, sessionCookieOptions(30 * 86400));
    return res;
  } catch (err) {
    if (isUniqueConstraintFailure(err)) {
      return NextResponse.json({ error: "email or handle already taken" }, { status: 409 });
    }
    console.error("[auth/register] registration transaction failed:", err);
    return NextResponse.json({ error: "registration could not be completed" }, { status: 500 });
  }
}
