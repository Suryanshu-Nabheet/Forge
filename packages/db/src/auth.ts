// Auth: password sessions + PAT verification for web and git transport.
// Deliberately dependency-light: scrypt hashing (node:crypto), token in DB.
// Better-Auth was evaluated; for this MVP we own a tiny, auditable surface.

import { createHash, randomBytes, scrypt, scryptSync, timingSafeEqual } from "node:crypto";
import { redisDeploymentPrefix } from "@forge/shared";
import { and, eq, gt, lt, sql, desc } from "drizzle-orm";
import { db, type DbSession } from "./db";
import { users, sessions, personalAccessTokens, sshKeys, auditLog, type AuditAction } from "./schema";

const SESSION_DAYS = 30;

// scrypt parameters, versioned so they can be raised without breaking
// existing hashes. Format: "scrypt:<N>:<r>:<p>:<salt>:<hash>" (new) or
// "<salt>:<hash>" (legacy, N=16384 r=8 p=1 — Node defaults at write time).
const SCRYPT_N = 2 ** 15;
const SCRYPT_r = 8;
const SCRYPT_p = 1;
const SCRYPT_KEYLEN = 64;
const LEGACY_SCRYPT_N = 16384;

// Fixed dummy hash (same cost as a real one) used to equalize timing on
// unknown-email login attempts. Regenerate with hashPassword() if the
// parameters above change.
const DUMMY_HASH = hashPassword("forge-timing-equalizer");

export function hashPassword(password: string): string {
  const salt = randomBytes(16).toString("hex");
  const hash = scryptSync(password, salt, SCRYPT_KEYLEN, { N: SCRYPT_N, r: SCRYPT_r, p: SCRYPT_p, maxmem: 64 * 1024 * 1024 }).toString("hex");
  return `scrypt:${SCRYPT_N}:${SCRYPT_r}:${SCRYPT_p}:${salt}:${hash}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parsed = parseStoredHash(stored);
  if (!parsed) return false;
  const { N, r, p, salt, hash } = parsed;
  const candidate = await new Promise<Buffer | null>((resolve) => {
    scrypt(password, salt, SCRYPT_KEYLEN, { N, r, p, maxmem: 64 * 1024 * 1024 }, (err, derived) => {
      resolve(err ? null : derived);
    });
  });
  if (!candidate) return false;
  const expected = Buffer.from(hash, "hex");
  return candidate.length === expected.length && timingSafeEqual(candidate, expected);
}

function parseStoredHash(stored: string): { N: number; r: number; p: number; salt: string; hash: string } | null {
  const parts = stored.split(":");
  if (parts.length === 6 && parts[0] === "scrypt") {
    const [, nStr, rStr, pStr, salt, hash] = parts;
    const N = Number(nStr);
    const r = Number(rStr);
    const p = Number(pStr);
    if (!Number.isInteger(N) || !Number.isInteger(r) || !Number.isInteger(p) || N <= 0) return null;
    return { N, r, p, salt, hash };
  }
  // Legacy "salt:hash" (two hex segments) written before versioning.
  if (parts.length === 2 && /^[0-9a-f]+$/i.test(parts[0]!) && /^[0-9a-f]+$/i.test(parts[1]!)) {
    return { N: LEGACY_SCRYPT_N, r: 8, p: 1, salt: parts[0]!, hash: parts[1]! };
  }
  return null;
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

// ---------- sessions ----------

export async function createSession(userId: number): Promise<string> {
  const token = randomBytes(32).toString("hex");
  const expiresAt = new Date(Date.now() + SESSION_DAYS * 86400_000);
  // Store only the sha256 of the token: a DB read must not yield usable sessions.
  await db.insert(sessions).values({ token: sha256Hex(token), userId, expiresAt });
  return token;
}

export interface AuthUser {
  id: number;
  email: string;
  name: string;
  handle: string;
  avatarUrl: string | null;
}

export async function userFromSessionToken(token: string | undefined | null): Promise<AuthUser | null> {
  if (!token) return null;
  const rows = await db
    .select({
      id: users.id,
      email: users.email,
      name: users.name,
      handle: users.handle,
      avatarUrl: users.avatarUrl,
    })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .where(and(eq(sessions.token, sha256Hex(token)), gt(sessions.expiresAt, new Date())))
    .limit(1);
  return rows[0] ?? null;
}

export async function destroySession(token: string): Promise<void> {
  await db.delete(sessions).where(eq(sessions.token, sha256Hex(token)));
}

export async function registerUser(email: string, name: string, handle: string, password: string): Promise<AuthUser> {
  const passwordHash = hashPassword(password);
  const [row] = await db
    .insert(users)
    .values({ email, name, handle, passwordHash })
    .returning({ id: users.id, email: users.email, name: users.name, handle: users.handle, avatarUrl: users.avatarUrl });
  if (!row) throw new Error("registration failed");
  return row;
}

/** Create an account, its first session, and its audit event as one unit. */
export async function registerUserWithSession(
  email: string,
  name: string,
  handle: string,
  password: string,
): Promise<{ user: AuthUser; token: string }> {
  const passwordHash = hashPassword(password);
  const token = randomBytes(32).toString("hex");
  const expiresAt = new Date(Date.now() + SESSION_DAYS * 86400_000);
  const user = await db.transaction(async (tx) => {
    const [row] = await tx
      .insert(users)
      .values({ email, name, handle, passwordHash })
      .returning({ id: users.id, email: users.email, name: users.name, handle: users.handle, avatarUrl: users.avatarUrl });
    if (!row) throw new Error("registration failed");

    await tx.insert(sessions).values({ token: sha256Hex(token), userId: row.id, expiresAt });
    await tx.insert(auditLog).values({
      actorId: row.id,
      actorHandle: row.handle,
      action: "auth.register",
      targetType: "account",
      targetId: row.handle,
    });
    return row;
  });

  return { user, token };
}

export async function loginUser(email: string, password: string): Promise<AuthUser | null> {
  const rows = await db.select().from(users).where(eq(users.email, email)).limit(1);
  const user = rows[0];
  if (!user) {
    // Equalize timing so unknown emails don't reveal account existence.
    await verifyPassword(password, DUMMY_HASH);
    return null;
  }
  if (!(await verifyPassword(password, user.passwordHash))) return null;
  return { id: user.id, email: user.email, name: user.name, handle: user.handle, avatarUrl: user.avatarUrl };
}

// ---------- login rate limiting (brute-force protection) ----------
// Attempts are reserved before password/code verification. That makes the
// limit atomic under concurrent requests; failed attempts remain in the
// sliding window and successful checks release their own reservation.
const MAX_FAILURES = 5;
const WINDOW_MS = 60_000;
const MAX_TRACKED_KEYS = 10_000;
const LOGIN_IP_RATE_LIMIT = positiveIntegerSetting("FORGE_LOGIN_IP_RATE_LIMIT", 300, 100_000);
type LoginAttempt = { id: string; timestamp: number; status: "pending" | "failed" };
const loginAttempts = new Map<string, LoginAttempt[]>();
const lockoutAuditUntil = new Map<string, number>();
const SIGNUP_RATE_LIMIT = positiveIntegerSetting("FORGE_SIGNUP_RATE_LIMIT", 20, 100_000);
const SIGNUP_RATE_WINDOW_MS = positiveIntegerSetting("FORGE_SIGNUP_RATE_WINDOW_SECONDS", 900, 86_400) * 1000;
const signupAttempts = new Map<string, number[]>();
const loginIpAttempts = new Map<string, number[]>();

function positiveIntegerSetting(name: string, fallback: number, maximum: number): number {
  const value = Number(process.env[name]);
  return Number.isSafeInteger(value) && value > 0 && value <= maximum ? value : fallback;
}

// ---------- Redis-backed limiter (multi-replica deployments) ----------
// Feature-detected: REDIS_URL set → shared sliding window across replicas.
// Absent → the in-memory Map below (single-process topology). Same API,
// same semantics; Redis failures degrade to in-memory rather than
// locking people out.

interface RedisLike {
  set(key: string, value: string, ...args: Array<string | number>): Promise<string | null>;
  eval(script: string, numberOfKeys: number, ...args: Array<string | number>): Promise<unknown>;
  del(key: string, ...keys: string[]): Promise<number>;
}

let redis: RedisLike | null = null;
let redisInit: Promise<RedisLike | null> | null = null;

async function getRedis(): Promise<RedisLike | null> {
  if (redis) return redis;
  if (!redisInit) {
    redisInit = (async () => {
      if (!process.env.REDIS_URL) return null;
      try {
        const mod = await import("ioredis");
        const client = new mod.default(process.env.REDIS_URL, {
          lazyConnect: false,
          maxRetriesPerRequest: 1,
          connectTimeout: 2000,
        });
        client.on("error", (err) => console.error("[db] redis error:", err.message));
        return client as unknown as RedisLike;
      } catch {
        return null;
      }
    })();
  }
  redis = await redisInit;
  return redis;
}

const loginAttemptBucket = (email: string, ip: string) => JSON.stringify([email, ip]);
const redisPrefix = () => redisDeploymentPrefix(process.env.FORGE_DEPLOYMENT_ID);
const loginAttemptKey = (email: string, ip: string) => `${redisPrefix()}loginattempt:${Buffer.from(loginAttemptBucket(email, ip)).toString("base64url")}`;
const lockoutAuditKey = (email: string, ip: string) => `${redisPrefix()}loginlockout:${Buffer.from(JSON.stringify([email, ip])).toString("base64url")}`;
const localLockoutAuditKey = loginAttemptBucket;
const loginIpRateKey = (ip: string) => `${redisPrefix()}loginiprate:${Buffer.from(ip).toString("base64url")}`;
const signupRateKey = (ip: string) => `${redisPrefix()}signuprate:${Buffer.from(ip).toString("base64url")}`;

export interface LoginAttemptDecision {
  allowed: boolean;
  retryAfterSeconds: number;
  reservationId?: string;
}

export interface RateLimitDecision {
  allowed: boolean;
  retryAfterSeconds: number;
}

export type SignupRateLimitDecision = RateLimitDecision;
export type LoginIpRateLimitDecision = RateLimitDecision;

function localSlidingWindowRateLimit(
  attemptsByKey: Map<string, number[]>,
  key: string,
  limit: number,
  windowMs: number,
  now = Date.now(),
): RateLimitDecision {
  const cutoff = now - windowMs;
  const attempts = (attemptsByKey.get(key) ?? []).filter((timestamp) => timestamp > cutoff);
  if (attempts.length >= limit) {
    attemptsByKey.set(key, attempts);
    return {
      allowed: false,
      retryAfterSeconds: Math.max(1, Math.ceil((attempts[0]! + windowMs - now) / 1000)),
    };
  }

  if (!attemptsByKey.has(key) && attemptsByKey.size >= MAX_TRACKED_KEYS) {
    for (const [bucket, values] of attemptsByKey) {
      const fresh = values.filter((timestamp) => timestamp > cutoff);
      if (fresh.length === 0) attemptsByKey.delete(bucket);
      else attemptsByKey.set(bucket, fresh);
    }
    if (attemptsByKey.size >= MAX_TRACKED_KEYS) {
      const oldest = attemptsByKey.keys().next().value;
      if (oldest !== undefined) attemptsByKey.delete(oldest);
    }
  }
  attempts.push(now);
  attemptsByKey.set(key, attempts);
  return { allowed: true, retryAfterSeconds: 0 };
}

const SHARED_RATE_LIMIT_SCRIPT = `
local key = KEYS[1]
local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
local window = tonumber(ARGV[1])
local limit = tonumber(ARGV[2])
redis.call('ZREMRANGEBYSCORE', key, '-inf', now - window)
local count = redis.call('ZCARD', key)
if count >= limit then
  local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
  local retry = window - (now - tonumber(oldest[2]))
  redis.call('PEXPIRE', key, window + 1000)
  return {0, math.max(1, math.ceil(retry / 1000))}
end
redis.call('ZADD', key, now, ARGV[3])
redis.call('PEXPIRE', key, window + 1000)
return {1, 0}
`;

async function checkSharedSlidingWindowRateLimitAsync(
  key: string,
  attemptsByKey: Map<string, number[]>,
  bucket: string,
  limit: number,
  windowMs: number,
): Promise<RateLimitDecision> {
  const r = await getRedis();
  if (r) {
    try {
      const result = await r.eval(
        SHARED_RATE_LIMIT_SCRIPT,
        1,
        key,
        String(windowMs),
        String(limit),
        randomBytes(16).toString("hex"),
      );
      if (!Array.isArray(result) || result.length < 2) throw new Error("invalid Redis rate limit response");
      return { allowed: Number(result[0]) === 1, retryAfterSeconds: Math.max(0, Number(result[1]) || 0) };
    } catch { /* use the bounded local fallback while Redis is unavailable */ }
  }
  return localSlidingWindowRateLimit(attemptsByKey, bucket, limit, windowMs);
}

/** Consume one signup attempt, shared between replicas when Redis is configured. */
export async function checkSignupRateLimitAsync(clientIp: string): Promise<SignupRateLimitDecision> {
  return checkSharedSlidingWindowRateLimitAsync(
    signupRateKey(clientIp), signupAttempts, clientIp, SIGNUP_RATE_LIMIT, SIGNUP_RATE_WINDOW_MS,
  );
}

/** Bound login work across different account names from the same client IP. */
export async function checkLoginIpRateLimitAsync(clientIp: string): Promise<LoginIpRateLimitDecision> {
  return checkSharedSlidingWindowRateLimitAsync(
    loginIpRateKey(clientIp), loginIpAttempts, clientIp, LOGIN_IP_RATE_LIMIT, WINDOW_MS,
  );
}

async function redisClear(email: string, ip: string): Promise<void> {
  const r = await getRedis();
  if (!r) return;
  try {
    await r.del(loginAttemptKey(email, ip), lockoutAuditKey(email, ip));
  } catch { /* degrade */ }
}

const LOGIN_ATTEMPT_RESERVE_SCRIPT = `
local key = KEYS[1]
local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
local window = tonumber(ARGV[1])
local limit = tonumber(ARGV[2])
local token = ARGV[3]
redis.call('ZREMRANGEBYSCORE', key, '-inf', now - window)
local count = redis.call('ZCARD', key)
if count >= limit then
  local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
  local retry = window - (now - tonumber(oldest[2]))
  return {0, math.max(1, math.ceil(retry / 1000))}
end
redis.call('ZADD', key, now, token .. ':p')
redis.call('PEXPIRE', key, window + 1000)
return {1, 0}
`;

const LOGIN_ATTEMPT_COMPLETE_SCRIPT = `
local key = KEYS[1]
local token = ARGV[1]
local succeeded = ARGV[2] == '1'
local pending = token .. ':p'
local failed = token .. ':f'
local score = redis.call('ZSCORE', key, pending)
local failedScore = redis.call('ZSCORE', key, failed)
if not score and not failedScore then return 0 end
if succeeded then
  local members = redis.call('ZRANGE', key, 0, -1)
  for _, member in ipairs(members) do
    if member == pending or string.sub(member, -2) == ':f' then
      redis.call('ZREM', key, member)
    end
  end
elseif score then
  redis.call('ZREM', key, pending)
  redis.call('ZADD', key, tonumber(score), failed)
end
return 1
`;

function pruneLocalLoginAttempts(now: number): void {
  for (const [key, attempts] of loginAttempts) {
    const fresh = attempts.filter((attempt) => now - attempt.timestamp < WINDOW_MS);
    if (fresh.length === 0) loginAttempts.delete(key);
    else loginAttempts.set(key, fresh);
  }
}

function reserveLocalLoginAttempt(email: string, ip: string, reservationId: string, now = Date.now()): LoginAttemptDecision {
  const key = loginAttemptBucket(email, ip);
  const attempts = (loginAttempts.get(key) ?? []).filter((attempt) => now - attempt.timestamp < WINDOW_MS);
  if (attempts.length >= MAX_FAILURES) {
    loginAttempts.set(key, attempts);
    return {
      allowed: false,
      retryAfterSeconds: Math.max(1, Math.ceil((attempts[0]!.timestamp + WINDOW_MS - now) / 1000)),
    };
  }

  if (!loginAttempts.has(key) && loginAttempts.size >= MAX_TRACKED_KEYS) {
    pruneLocalLoginAttempts(now);
    if (loginAttempts.size >= MAX_TRACKED_KEYS) {
      const oldest = loginAttempts.keys().next().value;
      if (oldest !== undefined) loginAttempts.delete(oldest);
    }
  }
  attempts.push({ id: reservationId, timestamp: now, status: "pending" });
  loginAttempts.set(key, attempts);
  return { allowed: true, retryAfterSeconds: 0, reservationId };
}

/** Atomically reserve a login check before doing password or 2FA verification. */
export async function reserveLoginAttemptAsync(email: string, ip: string): Promise<LoginAttemptDecision> {
  const reservationId = randomBytes(16).toString("hex");
  const r = await getRedis();
  if (r) {
    try {
      const key = loginAttemptKey(email, ip);
      const result = await r.eval(
        LOGIN_ATTEMPT_RESERVE_SCRIPT,
        1,
        key,
        String(WINDOW_MS),
        String(MAX_FAILURES),
        reservationId,
      );
      if (!Array.isArray(result) || result.length < 2) throw new Error("invalid Redis login limiter response");
      const allowed = Number(result[0]) === 1;
      return {
        allowed,
        retryAfterSeconds: Math.max(0, Number(result[1]) || 0),
        ...(allowed ? { reservationId } : {}),
      };
    } catch { /* use bounded process-local fallback while Redis is unavailable */ }
  }
  return reserveLocalLoginAttempt(email, ip, reservationId);
}

function completeLocalLoginAttempt(email: string, ip: string, reservationId: string, succeeded: boolean): void {
  const key = loginAttemptBucket(email, ip);
  const now = Date.now();
  const attempts = (loginAttempts.get(key) ?? []).filter((attempt) => now - attempt.timestamp < WINDOW_MS);
  const current = attempts.find((attempt) => attempt.id === reservationId);
  if (!current) return;
  if (succeeded) {
    const remaining = attempts.filter((attempt) => attempt.id !== reservationId && attempt.status === "pending");
    if (remaining.length === 0) loginAttempts.delete(key);
    else loginAttempts.set(key, remaining);
  } else {
    current.status = "failed";
    loginAttempts.set(key, attempts);
  }
}

/** Keep failed reservations; a success clears older failures and itself. */
export async function completeLoginAttemptAsync(
  email: string,
  ip: string,
  reservationId: string | undefined,
  succeeded: boolean,
): Promise<void> {
  if (!reservationId) return;
  const r = await getRedis();
  if (r) {
    try {
      const key = loginAttemptKey(email, ip);
      const updated = await r.eval(LOGIN_ATTEMPT_COMPLETE_SCRIPT, 1, key, reservationId, succeeded ? "1" : "0");
      if (Number(updated) === 1) {
        completeLocalLoginAttempt(email, ip, reservationId, succeeded);
        return;
      }
    } catch { /* update the bounded process-local fallback if available */ }
  }
  completeLocalLoginAttempt(email, ip, reservationId, succeeded);
}

export async function clearLoginFailuresAsync(email: string, ip: string): Promise<void> {
  await redisClear(email, ip);
  loginAttempts.delete(loginAttemptBucket(email, ip));
  lockoutAuditUntil.delete(localLockoutAuditKey(email, ip));
}

/** Claim the one lockout audit event for this account bucket and window. */
export async function shouldRecordLoginLockoutAsync(email: string, ip: string): Promise<boolean> {
  const r = await getRedis();
  if (r) {
    try {
      return (await r.set(lockoutAuditKey(email, ip), "1", "EX", Math.ceil(WINDOW_MS / 1000), "NX")) === "OK";
    } catch { /* fall back to the process-local guard */ }
  }

  const now = Date.now();
  const key = localLockoutAuditKey(email, ip);
  const expiresAt = lockoutAuditUntil.get(key);
  if (expiresAt !== undefined && expiresAt > now) return false;
  if (expiresAt !== undefined) lockoutAuditUntil.delete(key);
  if (lockoutAuditUntil.size >= MAX_TRACKED_KEYS) {
    const oldest = lockoutAuditUntil.keys().next().value;
    if (oldest !== undefined) lockoutAuditUntil.delete(oldest);
  }
  lockoutAuditUntil.set(key, now + WINDOW_MS);
  return true;
}

// ---------- personal access tokens ----------

export interface PatRecord {
  id: number;
  userId: number;
  name: string;
  prefix: string;
  scopes: string[];
  lastUsedAt: Date | null;
}

export async function createPat(
  userId: number,
  name: string,
  scopes: string[],
  opts?: { expiresInDays?: number },
): Promise<{ record: PatRecord; token: string }> {
  const secret = randomBytes(24).toString("base64url");
  const token = `forge_pat_${secret}`;
  const tokenHash = sha256Hex(token);
  const prefix = token.slice(0, 14);
  const expiresAt = opts?.expiresInDays
    ? new Date(Date.now() + opts.expiresInDays * 86400_000)
    : null;
  const [row] = await db
    .insert(personalAccessTokens)
    .values({ userId, name, tokenHash, prefix, scopes, expiresAt })
    .returning({ id: personalAccessTokens.id, prefix: personalAccessTokens.prefix, scopes: personalAccessTokens.scopes, name: personalAccessTokens.name, lastUsedAt: personalAccessTokens.lastUsedAt, userId: personalAccessTokens.userId });
  if (!row) throw new Error("pat creation failed");
  return { record: row, token };
}

export async function verifyPat(token: string): Promise<{ userId: number; scopes: string[] } | null> {
  const tokenHash = sha256Hex(token);
  const rows = await db
    .select({ userId: personalAccessTokens.userId, scopes: personalAccessTokens.scopes, expiresAt: personalAccessTokens.expiresAt, revokedAt: personalAccessTokens.revokedAt })
    .from(personalAccessTokens)
    .where(eq(personalAccessTokens.tokenHash, tokenHash))
    .limit(1);
  const row = rows[0];
  if (!row) return null;
  if (row.revokedAt) return null;
  if (row.expiresAt && row.expiresAt.getTime() <= Date.now()) return null;
  // fire-and-forget lastUsed update (never crash the request path)
  db
    .update(personalAccessTokens)
    .set({ lastUsedAt: new Date() })
    .where(eq(personalAccessTokens.tokenHash, tokenHash))
    .catch(() => {});
  return { userId: row.userId, scopes: row.scopes };
}

export async function revokePat(userId: number, patId: number): Promise<void> {
  // Soft-revoke: keep the row (hash + name) for audit, reject on verify.
  await db
    .update(personalAccessTokens)
    .set({ revokedAt: new Date() })
    .where(and(eq(personalAccessTokens.id, patId), eq(personalAccessTokens.userId, userId)));
}

// ---------- ssh keys ----------

export function sshFingerprint(publicKey: string): string {
  // sha256 fingerprint of the decoded key blob
  const parts = publicKey.trim().split(/\s+/);
  const blob = parts[1];
  if (!blob) return "unknown";
  const decoded = Buffer.from(blob, "base64");
  return sshFingerprintFromBlob(decoded);
}

/** Fingerprint an SSH wire-format public-key blob without parsing every stored key. */
export function sshFingerprintFromBlob(blob: Buffer): string {
  const hash = createHash("sha256").update(blob).digest("base64").replace(/=+$/, "");
  return `SHA256:${hash}`;
}

export async function addSshKey(userId: number, title: string, publicKey: string): Promise<void> {
  const fingerprint = sshFingerprint(publicKey);
  await db.insert(sshKeys).values({ userId, title, fingerprint, publicKey });
}

export async function listSshKeys(userId: number): Promise<Array<{ id: number; title: string; fingerprint: string; createdAt: Date }>> {
  return db
    .select({ id: sshKeys.id, title: sshKeys.title, fingerprint: sshKeys.fingerprint, createdAt: sshKeys.createdAt })
    .from(sshKeys)
    .where(eq(sshKeys.userId, userId))
    .orderBy(sql`${sshKeys.id} desc`);
}

export async function deleteSshKey(userId: number, keyId: number): Promise<void> {
  await db.delete(sshKeys).where(and(eq(sshKeys.id, keyId), eq(sshKeys.userId, userId)));
}

// ---------- audit log ----------

export interface AuditEntry {
  actorId: number | null;
  actorHandle: string | null;
  action: AuditAction | string;
  targetType?: string | null;
  targetId?: string | null;
  ip?: string | null;
  data?: Record<string, unknown>;
}

/** Append an audit event. Never throws into the caller — audit failures are
 * logged but must not fail the user-facing operation that triggered them. */
export async function recordAudit(entry: AuditEntry, database: DbSession = db): Promise<void> {
  try {
    await database.insert(auditLog).values({
      actorId: entry.actorId,
      actorHandle: entry.actorHandle,
      action: entry.action,
      targetType: entry.targetType ?? null,
      targetId: entry.targetId ?? null,
      ip: entry.ip ?? null,
      data: entry.data ?? {},
    });
  } catch (err) {
    console.error("[audit] failed to record:", entry.action, err);
  }
}

/** Recent audit events, newest first (admin/observability surface). */
export async function recentAudit(limit = 100) {
  return db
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
    .orderBy(desc(auditLog.id))
    .limit(limit);
}
