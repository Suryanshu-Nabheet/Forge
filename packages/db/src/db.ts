// Drizzle client over node-postgres.

import pg from "pg";
import type { PoolClient } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import * as schema from "./schema";
import { postgresPoolSettings } from "./pool-config";

// Next.js bundles route handlers separately from the custom server and worker
// modules. Keep the pool on the Node process global so those module copies all
// share the same configured connection budget.
declare global {
  // eslint-disable-next-line no-var
  var __forgeDatabasePool: pg.Pool | undefined;
}

const pool = globalThis.__forgeDatabasePool ??= new pg.Pool({
  connectionString: process.env.DATABASE_URL ?? `postgresql://${process.env.USER ?? "postgres"}@localhost:5432/forge`,
  ...postgresPoolSettings(process.env),
  application_name: "forge",
});

// Postgres restarts / failovers error on idle clients; without a listener
// that surfaces as an uncaught exception in the shared web+worker process.
if (pool.listenerCount("error") === 0) {
  pool.on("error", (err) => {
    console.error("[db] idle client error:", err.message);
  });
}

export const db = drizzle(pool, { schema });
export { schema };
export type Db = typeof db;
export type DbSession = Omit<Db, "$client">;

/**
 * Serialize work by a database-scoped key while keeping callback queries on
 * the lock connection. Waiting callers release their connection between
 * nonblocking lock attempts so they cannot starve the lock holder's work.
 * Use a stable numeric namespace plus a text key.
 */
export async function withAdvisoryLock<T>(
  namespace: number,
  key: string,
  callback: (session: DbSession) => Promise<T>,
): Promise<T> {
  let client: PoolClient | undefined;
  let locked = false;
  let callbackFailed = false;

  try {
    let delayMs = 20;
    while (!client) {
      const attempt = await pool.connect();
      let acquired: boolean;
      try {
        const result = await attempt.query<{ acquired: boolean }>(
          "SELECT pg_try_advisory_lock($1, hashtext($2)) AS acquired",
          [namespace, key],
        );
        acquired = result.rows[0]?.acquired === true;
      } catch (error) {
        attempt.release(error instanceof Error ? error : new Error(String(error)));
        throw error;
      }
      if (acquired) {
        client = attempt;
        locked = true;
        break;
      }
      attempt.release();
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      delayMs = Math.min(delayMs * 2, 250);
    }

    return await callback(drizzle(client, { schema }));
  } catch (error) {
    callbackFailed = true;
    throw error;
  } finally {
    let releaseError: Error | undefined;
    if (client && locked) {
      try {
        await client.query("SELECT pg_advisory_unlock($1, hashtext($2))", [namespace, key]);
      } catch (error) {
        releaseError = error instanceof Error ? error : new Error(String(error));
      }
    }
    client?.release(releaseError);
    if (releaseError && !callbackFailed) throw releaseError;
  }
}
