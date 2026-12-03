import path from "node:path";
import { execFileSync } from "node:child_process";
import pg from "pg";
import { BROWSER_TEST_DB, browserAdminDatabaseUrl, browserDatabaseUrl } from "./database";

async function prepareDatabase(): Promise<void> {
  // This script can be run directly, so validate the target before dropping or
  // creating any database, even outside the Playwright runner.
  browserDatabaseUrl();
  const admin = new pg.Client({ connectionString: browserAdminDatabaseUrl() });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS "${BROWSER_TEST_DB}" WITH (FORCE)`);
  await admin.query(`CREATE DATABASE "${BROWSER_TEST_DB}"`);
  await admin.end();

  execFileSync("pnpm", ["--filter", "@forge/web", "exec", "tsx", "../../packages/db/src/migrate.ts"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      DATABASE_URL: browserDatabaseUrl(),
      FORGE_MIGRATIONS_DIR: path.resolve(process.cwd(), "drizzle"),
    },
    stdio: "inherit",
  });

  const client = new pg.Client({ connectionString: browserDatabaseUrl() });
  await client.connect();
  await client.query(`
    CREATE OR REPLACE FUNCTION cosine_distance(a real[], b real[]) RETURNS real AS $$
      SELECT 1.0 - (SELECT sum(x*y) FROM unnest(a,b) AS t(x,y));
    $$ LANGUAGE SQL IMMUTABLE;
  `);
  await client.end();
}

prepareDatabase().catch((error: unknown) => {
  console.error("[browser-test] failed to prepare isolated database:", error);
  process.exitCode = 1;
});
