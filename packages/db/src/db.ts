// Drizzle client over node-postgres.

import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import * as schema from "./schema";

const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL ?? `postgresql://${process.env.USER ?? "postgres"}@localhost:5432/forge`,
  max: 20,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 10_000,
  application_name: "forge",
});

// Postgres restarts / failovers error on idle clients; without a listener
// that surfaces as an uncaught exception in the shared web+worker process.
pool.on("error", (err) => {
  console.error("[db] idle client error:", err.message);
});

export const db = drizzle(pool, { schema });
export { schema };
export type Db = typeof db;
export type DbSession = Omit<Db, "$client">;

/**
 * Serialize work by a database-scoped key while keeping all callback queries on
 * the same pooled connection. Use a stable numeric namespace plus a text key.
 */
export async function withAdvisoryLock<T>(
  namespace: number,
  key: string,
  callback: (session: DbSession) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  const session = drizzle(client, { schema });
  let locked = false;
  let callbackFailed = false;

  try {
    await client.query("SELECT pg_advisory_lock($1, hashtext($2))", [namespace, key]);
    locked = true;
    return await callback(session);
  } catch (error) {
    callbackFailed = true;
    throw error;
  } finally {
    let releaseError: Error | undefined;
    if (locked) {
      try {
        await client.query("SELECT pg_advisory_unlock($1, hashtext($2))", [namespace, key]);
      } catch (error) {
        releaseError = error instanceof Error ? error : new Error(String(error));
      }
    }
    client.release(releaseError);
    if (releaseError && !callbackFailed) throw releaseError;
  }
}
