// POST /api/2fa — TOTP enrollment + management (session-scoped).
//   { action: "enroll" }              → generate secret + otpauth URL (unconfirmed)
//   { action: "confirm", code }       → verify code, enable 2FA, return recovery codes (shown once)
//   { action: "disable", code }       → verify a current code, disable 2FA
// GET /api/2fa → { enabled: boolean }

import { NextResponse } from "next/server";
import { and, eq, isNull } from "drizzle-orm";
import {
  db, users, recordAudit, generateTotpSecret, verifyTotpAt, generateRecoveryCodes,
  consumeRecoveryCode, reserveLoginAttemptAsync, completeLoginAttemptAsync,
} from "@forge/db";
import { requireUser, unauthorized } from "@/server/session";
import { clientIpFromRequest } from "@/server/client-ip";

export async function GET() {
  const user = await requireUser();
  if (!user) return unauthorized();
  const row = (await db.select({ enabledAt: users.totpEnabledAt }).from(users).where(eq(users.id, user.id)).limit(1))[0];
  return NextResponse.json({ enabled: Boolean(row?.enabledAt) });
}

export async function POST(req: Request) {
  const user = await requireUser();
  if (!user) return unauthorized();
  const body = (await req.json().catch(() => ({}))) as { action?: string; code?: string; recoveryCode?: string };

  const action = body.action ?? "";

  if (action === "enroll") {
    const secret = generateTotpSecret();
    const url = `otpauth://totp/Forge:${encodeURIComponent(user.email)}?secret=${secret}&issuer=Forge&algorithm=SHA1&digits=6&period=30`;
    return NextResponse.json({ secret, url });
  }

  if (action === "confirm") {
    const code = String(body.code ?? "").trim();
    if (!/^\d{6}$/.test(code)) return NextResponse.json({ error: "6-digit code required" }, { status: 400 });
    // The secret must have been generated in this session step; require the
    // client to echo it back (it was displayed for QR setup) — we never
    // persist unconfirmed secrets.
    const secret = (body as { secret?: string }).secret?.trim() ?? "";
    if (!secret) return NextResponse.json({ error: "secret required" }, { status: 400 });
    if (verifyTotpAt(secret, code) === null) {
      return NextResponse.json({ error: "invalid code — check your authenticator clock" }, { status: 400 });
    }
    const { encryptSecret } = await import("@forge/db");
    const { codes, stored } = generateRecoveryCodes();
    const enabled = await db.update(users).set({
      totpSecret: encryptSecret(secret),
      totpEnabledAt: new Date(),
      totpLastCounter: null,
      recoveryCodes: stored,
    }).where(and(
      eq(users.id, user.id),
      isNull(users.totpSecret),
      isNull(users.totpEnabledAt),
    )).returning({ id: users.id });
    if (enabled.length === 0) {
      return NextResponse.json(
        { error: "two-factor authentication is already enabled; disable it before setting up a new authenticator" },
        { status: 409 },
      );
    }
    await recordAudit({ actorId: user.id, actorHandle: user.handle, action: "2fa.enable", targetType: "account", targetId: user.handle });
    return NextResponse.json({ ok: true, recoveryCodes: codes });
  }

  if (action === "rotate-recovery-codes") {
    const code = String(body.code ?? "").trim();
    if (!/^\d{6}$/.test(code)) return NextResponse.json({ error: "6-digit code required" }, { status: 400 });
    const row = (await db.select({
      totpSecret: users.totpSecret,
      totpEnabledAt: users.totpEnabledAt,
      totpLastCounter: users.totpLastCounter,
      recoveryCodes: users.recoveryCodes,
    }).from(users).where(eq(users.id, user.id)).limit(1))[0];
    if (!row?.totpSecret || !row.totpEnabledAt) {
      return NextResponse.json({ error: "2FA is not enabled" }, { status: 400 });
    }

    const limitKey = `twofa-recovery-rotate:${clientIpFromRequest(req) ?? "unknown"}`;
    const attempt = await reserveLoginAttemptAsync(user.email, limitKey);
    if (!attempt.allowed) {
      return NextResponse.json(
        { error: "too many attempts — wait a minute and try again" },
        { status: 429, headers: { "Retry-After": String(attempt.retryAfterSeconds || 60) } },
      );
    }

    const { decryptSecret } = await import("@forge/db");
    let secret: string;
    try {
      secret = decryptSecret(row.totpSecret);
    } catch {
      await completeLoginAttemptAsync(user.email, limitKey, attempt.reservationId, false);
      return NextResponse.json({ error: "two-factor settings changed; try again" }, { status: 409 });
    }
    const counter = verifyTotpAt(secret, code);
    if (counter === null || (row.totpLastCounter !== null && counter <= row.totpLastCounter)) {
      await completeLoginAttemptAsync(user.email, limitKey, attempt.reservationId, false);
      await recordAudit({ actorId: user.id, actorHandle: user.handle, action: "auth.totp_failed", targetType: "account", targetId: user.handle });
      return NextResponse.json({ error: "invalid code" }, { status: 400 });
    }

    const { codes, stored } = generateRecoveryCodes();
    const conditions = [eq(users.id, user.id), eq(users.totpSecret, row.totpSecret)];
    conditions.push(row.recoveryCodes === null ? isNull(users.recoveryCodes) : eq(users.recoveryCodes, row.recoveryCodes));
    conditions.push(row.totpLastCounter === null ? isNull(users.totpLastCounter) : eq(users.totpLastCounter, row.totpLastCounter));
    const rotated = await db.update(users).set({ recoveryCodes: stored, totpLastCounter: counter })
      .where(and(...conditions)).returning({ id: users.id });
    if (rotated.length === 0) {
      await completeLoginAttemptAsync(user.email, limitKey, attempt.reservationId, false);
      return NextResponse.json({ error: "two-factor settings changed; try again" }, { status: 409 });
    }
    await completeLoginAttemptAsync(user.email, limitKey, attempt.reservationId, true);
    await recordAudit({ actorId: user.id, actorHandle: user.handle, action: "2fa.recovery_codes.rotate", targetType: "account", targetId: user.handle });
    return NextResponse.json({ ok: true, recoveryCodes: codes });
  }

  if (action === "disable") {
    const code = String(body.code ?? "").trim();
    const recoveryCode = String(body.recoveryCode ?? "").trim();
    if (code && recoveryCode) {
      return NextResponse.json({ error: "provide either an authenticator code or a recovery code" }, { status: 400 });
    }
    const row = (await db.select({
      totpSecret: users.totpSecret,
      totpLastCounter: users.totpLastCounter,
      recoveryCodes: users.recoveryCodes,
    }).from(users).where(eq(users.id, user.id)).limit(1))[0];
    if (!row?.totpSecret) return NextResponse.json({ error: "2FA is not enabled" }, { status: 400 });
    const limitKey = `twofa-disable:${clientIpFromRequest(req) ?? "unknown"}`;
    const attempt = await reserveLoginAttemptAsync(user.email, limitKey);
    if (!attempt.allowed) {
      return NextResponse.json(
        { error: "too many attempts — wait a minute and try again" },
        { status: 429, headers: { "Retry-After": String(attempt.retryAfterSeconds || 60) } },
      );
    }

    if (recoveryCode) {
      if (!row.recoveryCodes) {
        await completeLoginAttemptAsync(user.email, limitKey, attempt.reservationId, false);
        return NextResponse.json({ error: "no recovery codes available" }, { status: 400 });
      }
      const remaining = consumeRecoveryCode(row.recoveryCodes, recoveryCode);
      if (remaining === null) {
        await completeLoginAttemptAsync(user.email, limitKey, attempt.reservationId, false);
        await recordAudit({ actorId: user.id, actorHandle: user.handle, action: "auth.recovery_failed", targetType: "account", targetId: user.handle });
        return NextResponse.json({ error: "invalid recovery code" }, { status: 400 });
      }
      // Consume the recovery code and disable the factor in one conditional
      // write. A replay or concurrent use of the same code cannot reset 2FA.
      const disabled = await db.update(users).set({
        totpSecret: null,
        totpEnabledAt: null,
        totpLastCounter: null,
        recoveryCodes: null,
      }).where(and(
        eq(users.id, user.id),
        eq(users.totpSecret, row.totpSecret),
        eq(users.recoveryCodes, row.recoveryCodes),
      )).returning({ id: users.id });
      if (disabled.length === 0) {
        await completeLoginAttemptAsync(user.email, limitKey, attempt.reservationId, false);
        await recordAudit({ actorId: user.id, actorHandle: user.handle, action: "auth.recovery_failed", targetType: "account", targetId: user.handle });
        return NextResponse.json({ error: "invalid recovery code" }, { status: 400 });
      }
      await completeLoginAttemptAsync(user.email, limitKey, attempt.reservationId, true);
      await recordAudit({ actorId: user.id, actorHandle: user.handle, action: "2fa.disable", targetType: "account", targetId: user.handle, data: { method: "recovery_code" } });
      return NextResponse.json({ ok: true });
    }

    const { decryptSecret } = await import("@forge/db");
    let secret: string;
    try {
      secret = decryptSecret(row.totpSecret);
    } catch {
      // Undecryptable secret: FORGE_SECRET changed/unset since enrollment.
      // A current code cannot be verified against it, so the user is stuck —
      // allow an authenticated disable (the session already proves identity)
      // rather than a raw 500 and permanent lockout.
      const reset = await db.update(users).set({ totpSecret: null, totpEnabledAt: null, totpLastCounter: null, recoveryCodes: null })
        .where(and(eq(users.id, user.id), eq(users.totpSecret, row.totpSecret)))
        .returning({ id: users.id });
      if (reset.length === 0) {
        await completeLoginAttemptAsync(user.email, limitKey, attempt.reservationId, false);
        return NextResponse.json({ error: "two-factor settings changed; try again" }, { status: 409 });
      }
      await completeLoginAttemptAsync(user.email, limitKey, attempt.reservationId, true);
      await recordAudit({ actorId: user.id, actorHandle: user.handle, action: "2fa.disable", targetType: "account", targetId: user.handle, data: { reason: "secret_undecryptable" } });
      return NextResponse.json({ ok: true, note: "2FA was reset because its secret could no longer be decrypted (FORGE_SECRET changed). Re-enroll." });
    }
    // Replay guard: reject strictly-lower counters. The CURRENT counter is
    // accepted even if a login already used it — disable ends the
    // credential's life, so accepting the live window's code cannot enable
    // any replay (RFC 6238 §5.2 replay protection targets onward use).
    const counter = verifyTotpAt(secret, code);
    const last = row.totpLastCounter ?? null;
    if (counter === null || (last !== null && counter < last)) {
      await completeLoginAttemptAsync(user.email, limitKey, attempt.reservationId, false);
      await recordAudit({ actorId: user.id, actorHandle: user.handle, action: "auth.totp_failed", targetType: "account", targetId: user.handle });
      return NextResponse.json({ error: "invalid code" }, { status: 400 });
    }
    const disabled = await db.update(users).set({
      totpSecret: null,
      totpEnabledAt: null,
      totpLastCounter: null,
      recoveryCodes: null,
    }).where(and(
      eq(users.id, user.id),
      eq(users.totpSecret, row.totpSecret),
    )).returning({ id: users.id });
    if (disabled.length === 0) {
      await completeLoginAttemptAsync(user.email, limitKey, attempt.reservationId, false);
      return NextResponse.json({ error: "two-factor settings changed; try again" }, { status: 409 });
    }
    await completeLoginAttemptAsync(user.email, limitKey, attempt.reservationId, true);
    await recordAudit({ actorId: user.id, actorHandle: user.handle, action: "2fa.disable", targetType: "account", targetId: user.handle });
    return NextResponse.json({ ok: true });
  }

  return NextResponse.json({ error: "unknown action" }, { status: 400 });
}
