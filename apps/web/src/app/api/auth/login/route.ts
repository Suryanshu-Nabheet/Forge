// POST /api/auth/login — session login; sets forge_session cookie.
// Two-factor flow: when the password verifies and TOTP is enabled, the
// response is { totpRequired: true } WITHOUT a session; the client then
// repeats the request with { code } (or { recoveryCode }) to finish.
// Rate limited: 5 failed attempts per account and verified client address
// per minute → 429. Concurrent checks reserve slots before verification.
// The custom server attests the source address; forwarded headers are used
// only when their socket peer matches trusted proxy config.

import { NextResponse } from "next/server";
import {
  loginUser, createSession, checkLoginIpRateLimitAsync, reserveLoginAttemptAsync, completeLoginAttemptAsync,
  shouldRecordLoginLockoutAsync, recordAudit, verifyTotpAt, decryptSecret, consumeRecoveryCode,
} from "@forge/db";
import { and, eq, isNull, lt, or } from "drizzle-orm";
import { db, users } from "@forge/db";
import { readJsonObject } from "@/server/request-json";
import { sessionCookieOptions } from "@/server/session-cookie";
import { clientIpFromRequest } from "@/server/client-ip";

export async function POST(req: Request) {
  const parsed = await readJsonObject(req);
  if (!parsed.ok) {
    const message = parsed.status === 413 ? "request body too large" : "invalid JSON request body";
    return NextResponse.json({ error: message }, { status: parsed.status });
  }
  const { email: rawEmail, password, code, recoveryCode } = parsed.payload;
  if (typeof rawEmail !== "string" || typeof password !== "string") {
    return NextResponse.json({ error: "email and password must be strings" }, { status: 400 });
  }
  if ((code !== undefined && typeof code !== "string") || (recoveryCode !== undefined && typeof recoveryCode !== "string")) {
    return NextResponse.json({ error: "two-factor codes must be strings" }, { status: 400 });
  }
  const email = rawEmail.trim().toLowerCase(); // register lowercases; match it
  if (email.length > 320 || (typeof code === "string" && code.length > 32) || (typeof recoveryCode === "string" && recoveryCode.length > 64)) {
    return NextResponse.json({ error: "authentication field is too long" }, { status: 400 });
  }
  const ip = clientIpFromRequest(req) ?? "unknown";

  const ipLimit = await checkLoginIpRateLimitAsync(ip);
  if (!ipLimit.allowed) {
    if (await shouldRecordLoginLockoutAsync("__ip_login_limit__", ip)) {
      await recordAudit({
        actorId: null,
        actorHandle: null,
        action: "auth.login_ip_limited",
        targetType: "ip",
        targetId: ip,
        ip,
      });
    }
    return NextResponse.json(
      { error: "too many login requests from this address — wait before trying again" },
      { status: 429, headers: { "Retry-After": String(ipLimit.retryAfterSeconds || 60) } },
    );
  }

  const attempt = await reserveLoginAttemptAsync(email, ip);
  if (!attempt.allowed) {
    if (await shouldRecordLoginLockoutAsync(email, ip)) {
      await recordAudit({ actorId: null, actorHandle: email, action: "auth.login_locked", targetType: "account", targetId: email, ip });
    }
    return NextResponse.json(
      { error: "too many attempts — wait a minute and try again" },
      { status: 429, headers: { "Retry-After": String(attempt.retryAfterSeconds || 60) } },
    );
  }

  // Stage 2: a TOTP code or recovery code was submitted with valid
  // credentials — verify and finish login.
  if (code || recoveryCode) {
    const user = await loginUser(email, password);
    if (!user) {
      await completeLoginAttemptAsync(email, ip, attempt.reservationId, false);
      return NextResponse.json({ error: "invalid credentials" }, { status: 401 });
    }
    const row = (await db
      .select({ totpSecret: users.totpSecret, recoveryCodes: users.recoveryCodes, totpLastCounter: users.totpLastCounter })
      .from(users)
      .where(eq(users.id, user.id))
      .limit(1))[0];
    if (!row?.totpSecret) {
      await completeLoginAttemptAsync(email, ip, attempt.reservationId, true);
      return NextResponse.json({ error: "2FA is not enabled on this account" }, { status: 400 });
    }

    if (code) {
      let counter: number | null = null;
      try {
        counter = verifyTotpAt(decryptSecret(row.totpSecret), code.trim());
      } catch {
        counter = null; // decryption failure → treat as invalid code
      }
      // Replay guard (RFC 6238 §5.2): reject counters at/below the last
      // accepted one before attempting the atomic update below.
      const last = row.totpLastCounter ?? null;
      if (counter === null || (last !== null && counter <= last)) {
        await completeLoginAttemptAsync(email, ip, attempt.reservationId, false);
        await recordAudit({ actorId: user.id, actorHandle: user.handle, action: "auth.totp_failed", targetType: "account", targetId: user.handle, ip });
        return NextResponse.json({ error: "invalid code" }, { status: 401 });
      }
      // The conditional update is the replay guard's enforcement point. A
      // plain read followed by an update lets two app replicas accept the
      // same counter concurrently. PostgreSQL rechecks this predicate after
      // a competing row update commits, so only one request can advance it.
      const accepted = await db.update(users)
        .set({ totpLastCounter: counter })
        .where(and(
          eq(users.id, user.id),
          eq(users.totpSecret, row.totpSecret),
          or(isNull(users.totpLastCounter), lt(users.totpLastCounter, counter)),
        ))
        .returning({ id: users.id });
      if (accepted.length === 0) {
        await completeLoginAttemptAsync(email, ip, attempt.reservationId, false);
        await recordAudit({ actorId: user.id, actorHandle: user.handle, action: "auth.totp_failed", targetType: "account", targetId: user.handle, ip });
        return NextResponse.json({ error: "invalid code" }, { status: 401 });
      }
    } else if (recoveryCode) {
      if (!row.recoveryCodes) {
        await completeLoginAttemptAsync(email, ip, attempt.reservationId, true);
        return NextResponse.json({ error: "no recovery codes available" }, { status: 400 });
      }
      const remaining = consumeRecoveryCode(row.recoveryCodes, recoveryCode);
      if (remaining === null) {
        await completeLoginAttemptAsync(email, ip, attempt.reservationId, false);
        await recordAudit({ actorId: user.id, actorHandle: user.handle, action: "auth.recovery_failed", targetType: "account", targetId: user.handle, ip });
        return NextResponse.json({ error: "invalid recovery code" }, { status: 401 });
      }
      // Conditional update guards the single-use guarantee against a
      // read-modify-write race: only succeeds if the list is unchanged.
      const consumed = await db
        .update(users)
        .set({ recoveryCodes: remaining === "" ? null : remaining })
        .where(and(eq(users.id, user.id), eq(users.recoveryCodes, row.recoveryCodes)))
        .returning({ id: users.id });
      if (consumed.length === 0) {
        // A concurrent login consumed a code from the same list first.
        await completeLoginAttemptAsync(email, ip, attempt.reservationId, false);
        return NextResponse.json({ error: "invalid recovery code" }, { status: 401 });
      }
      await recordAudit({ actorId: user.id, actorHandle: user.handle, action: "auth.recovery_used", targetType: "account", targetId: user.handle, ip });
    }

    await completeLoginAttemptAsync(email, ip, attempt.reservationId, true);
    await recordAudit({ actorId: user.id, actorHandle: user.handle, action: "auth.login", targetType: "account", targetId: user.handle, ip });
    const token = await createSession(user.id);
    const res = NextResponse.json({ ok: true, user });
    res.cookies.set("forge_session", token, sessionCookieOptions(30 * 86400));
    return res;
  }

  // Stage 1: password-only. If 2FA is on, do NOT create a session yet.
  const user = await loginUser(email, password);
  if (!user) {
    await completeLoginAttemptAsync(email, ip, attempt.reservationId, false);
    await recordAudit({ actorId: null, actorHandle: email, action: "auth.login_failed", targetType: "account", targetId: email, ip });
    return NextResponse.json({ error: "invalid credentials" }, { status: 401 });
  }

  const row = (await db
    .select({ totpSecret: users.totpSecret })
    .from(users)
    .where(eq(users.id, user.id))
    .limit(1))[0];
  if (row?.totpSecret) {
    // Password verification succeeded. Release this reservation; the
    // second-factor request reserves its own slot.
    await completeLoginAttemptAsync(email, ip, attempt.reservationId, true);
    return NextResponse.json({ totpRequired: true });
  }

  await completeLoginAttemptAsync(email, ip, attempt.reservationId, true);
  await recordAudit({ actorId: user.id, actorHandle: user.handle, action: "auth.login", targetType: "account", targetId: user.handle, ip });
  const token = await createSession(user.id);
  const res = NextResponse.json({ ok: true, user });
  res.cookies.set("forge_session", token, sessionCookieOptions(30 * 86400));
  return res;
}
