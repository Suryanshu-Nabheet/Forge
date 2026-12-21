// Boot-time environment validation: fail fast on configurations that
// would otherwise fail silently in production (wrong DB target, per-process
// hook token across replicas, TOTP secrets that can't survive a restart).

import path from "node:path";
import { sql } from "drizzle-orm";
import { db } from "./db";

export interface EnvProblems {
  fatal: string[]; // boot must abort
  warnings: string[]; // boot continues, but loudly
}

export async function validateEnv(isProduction: boolean): Promise<EnvProblems> {
  const fatal: string[] = [];
  const warnings: string[] = [];

  if (isProduction && !process.env.DATABASE_URL) {
    fatal.push("DATABASE_URL is not set — production would silently target the local default database");
  }

  for (const [name, maximum] of [
    ["FORGE_SIGNUP_RATE_LIMIT", 100_000],
    ["FORGE_SIGNUP_RATE_WINDOW_SECONDS", 86_400],
    ["FORGE_LOGIN_IP_RATE_LIMIT", 100_000],
  ] as const) {
    const raw = process.env[name];
    if (raw === undefined || raw === "") continue;
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
      const message = `${name} must be an integer from 1 to ${maximum}`;
      if (isProduction) fatal.push(message);
      else warnings.push(message);
    }
  }

  if (isProduction && process.env.FORGE_EXTERNAL_URL && !process.env.FORGE_TRUSTED_PROXY_CIDRS) {
    warnings.push(
      "FORGE_EXTERNAL_URL is set without FORGE_TRUSTED_PROXY_CIDRS — signup and login throttling will see the proxy address for every client. " +
      "Configure trusted proxy CIDRs and have the final proxy overwrite X-Forwarded-For with one client IP.",
    );
  }

  if (isProduction && !process.env.FORGE_HOOK_TOKEN) {
    warnings.push(
      "FORGE_HOOK_TOKEN is auto-generated per process — web/worker splits or multi-replica " +
      "deployments will reject each other's hook callbacks. Set it explicitly.",
    );
  }

  // TOTP secrets are AES-GCM encrypted under FORGE_SECRET (falling back to
  // the per-process hook token). If secrets exist without FORGE_SECRET,
  // every restart re-keys and 2FA codes stop verifying.
  if (!process.env.FORGE_SECRET) {
    try {
      const has = await db.execute(sql`SELECT exists(SELECT 1 FROM users WHERE totp_secret IS NOT NULL) AS t`);
      if ((has.rows[0] as { t: boolean } | undefined)?.t) {
        const msg =
          "FORGE_SECRET is not set but TOTP secrets exist in the database — after a restart, " +
          "2FA codes will fail until users re-enroll (recovery codes keep working). Set FORGE_SECRET.";
        if (isProduction) fatal.push(msg);
        else warnings.push(msg);
      }
    } catch {
      // Table may not exist yet (pre-migration) — skip the check.
    }
  }

  const storageRoot = process.env.FORGE_STORAGE_ROOT;
  if (storageRoot && !path.isAbsolute(storageRoot) && !/^(apps|packages)\//.test(storageRoot)) {
    warnings.push(
      `FORGE_STORAGE_ROOT=${storageRoot} is cwd-relative — processes started ` +
      "from different directories (web vs standalone worker) would use different storage trees. " +
      "Use an absolute path or a workspace-relative value such as apps/web/data.",
    );
  }

  return { fatal, warnings };
}

