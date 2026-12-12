// Migration runner: applies pending SQL migrations from apps/web/drizzle
// at boot (or via `pnpm db:migrate`). Uses drizzle-orm's migrator against
// the same pg pool as the app; records applied migrations in the
// drizzle.__drizzle_migrations table, the same one drizzle-kit writes.
//
// Existing databases that predate the migration system (created via
// `drizzle-kit push`) have an empty journal: replaying the baseline would
// fail on CREATE TABLE. Those databases are baselined instead — the
// baseline journal entry is inserted without executing it — because their
// schema was already in sync at the time the baseline was generated.

import path from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { sql } from "drizzle-orm";
import { withAdvisoryLock, type DbSession } from "./db";

const JOURNAL = "drizzle.__drizzle_migrations";
const MIGRATION_LOCK_NAMESPACE = 0x464f5247; // "FORG"; stable across web and worker processes.

/** Apply pending migrations. Idempotent; safe to call at every boot. */
export async function runMigrations(): Promise<void> {
  await withAdvisoryLock(MIGRATION_LOCK_NAMESPACE, "schema-migrations", migrateLocked);
}

async function migrateLocked(migrationDb: DbSession): Promise<void> {
  // The SQL files live next to the web app that owns drizzle.config.ts.
  // Resolve from the monorepo root so both dev (apps/web cwd) and the
  // standalone worker work.
  const candidates = [
    process.env.FORGE_MIGRATIONS_DIR,
    path.resolve(process.cwd(), "drizzle"),
    path.resolve(process.cwd(), "apps/web/drizzle"),
  ].filter((p): p is string => Boolean(p));

  const dir = candidates.find((p) => existsSync(path.join(p, "meta")));
  if (!dir) {
    throw new Error(
      "migrations directory not found — set FORGE_MIGRATIONS_DIR or run from the monorepo/apps/web",
    );
  }

  const journalPath = path.join(dir, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8")) as {
    entries: Array<{ idx: number; tag: string; when: number }>;
  };
  const baseline = journal.entries[0];

  // Adopt pre-migration databases: journal table exists but is empty,
  // while the schema itself already has tables. Each migration is adopted
  // ONLY if its defining objects already exist (verified per entry) — a
  // database push-synced mid-release must not have later migrations marked
  // applied while their tables/columns are missing.
  if (baseline) {
    const hashes: Array<{ hash: string; when: number; probe: string | null; tag: string }> = journal.entries.map((e) => {
      const content = readFileSync(path.join(dir, `${e.tag}.sql`), "utf8");
      const created = allCreatedTables(content);
      return {
        hash: createHash("sha256").update(content).digest("hex"),
        // The migrator gates on created_at (milliseconds, "folderMillis")
        // — adopt with the exact same value it would have written.
        when: e.when,
        // Multi-probe: a marker table that must exist for adoption; null
        // when the migration creates nothing (adopt is then safe only if
        // it ALTERs nothing either — the isAlterOnly rule refuses those).
        probe: created.length === 1 ? created[0]! : null,
        tag: e.tag,
      };
    });
    const adopted = await adoptPreMigrationDatabase(migrationDb, hashes, dir);
    if (adopted) {
      console.log(`[db] adopted pre-migration schema entries (journal was empty; objects verified per entry)`);
    }
  }

  await migrate(migrationDb, { migrationsFolder: dir });
}

/**
 * If the journal exists but is empty while user tables exist, the database
 * was created before versioned migrations (drizzle-kit push). Record every
 * migration as already applied using the same content-hash the migrator
 * computes, so it skips them. Returns true if adopted.
 */
/**
 * ALL CREATE TABLE object names in a migration's SQL — adoption probes
 * every one (a push-era DB can have some tables but lack columns another
 * table gained mid-release; column-level drift inside a table is caught
 * by the ALTER-only rule, table-level drift by this multi-probe).
 */
function allCreatedTables(sqlText: string): string[] {
  const out: string[] = [];
  const re = /CREATE TABLE\s+(?:IF NOT EXISTS\s+)?(?:public\.)?"([a-z_]+)"/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(sqlText))) out.push(m[1]!);
  return out;
}

async function adoptPreMigrationDatabase(
  migrationDb: DbSession,
  entries: Array<{ hash: string; when: number; probe: string | null; tag: string }>,
  dir: string,
): Promise<boolean> {
  const journalExists = await migrationDb.execute(sql`SELECT to_regclass(${JOURNAL}) AS t`);
  const hasJournal = Boolean((journalExists.rows[0] as { t: string | null } | undefined)?.t);
  if (!hasJournal) return false; // fresh DB — migrate() creates the journal

  const journalRows = await migrationDb.execute(sql`SELECT count(*)::int AS n FROM ${sql.raw(JOURNAL)}`);
  if ((journalRows.rows[0] as { n: number }).n > 0) return false;

  const userTables = await migrationDb.execute(sql`
    SELECT count(*)::int AS n FROM information_schema.tables
    WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
  `);
  if ((userTables.rows[0] as { n: number }).n === 0) return false; // empty DB — run real migrations

  // Verify each entry before marking it applied. CREATE TABLE/INDEX
  // entries probe their named object; ALTER TABLE entries CANNOT be
  // probed by table existence (the table always exists — the migration
  // adds columns), so ALTER-only entries are never adopted and run for
  // real (the push-era schema lacks their columns by construction).
  let adoptedCount = 0;
  for (const [i, e] of entries.entries()) {
    const content = readFileSync(path.join(dir, `${e.tag}.sql`), "utf8");
    const isAlterOnly = /^ALTER TABLE/is.test(content.trim()) && !/CREATE (TABLE|INDEX)/is.test(content);
    const created = allCreatedTables(content);
    if (isAlterOnly) {
      console.log(`[db] ${e.tag} alters existing tables — running for real (columns verified only by execution)`);
      continue;
    }
    if (created.length === 0) {
      continue; // function-only SQL: adopt
    }
    if (created.length > 1) {
      // Baseline-style: multi-table. Adoption is only safe if EVERY
      // table it creates already exists; then the migration is a no-op
      // *for tables* — but its columns can still drift from a push-era
      // schema. Refuse loudly rather than guess: this database predates
      // versioned migrations and must be rebuilt (drop + migrate) or
      // re-push-synced by an operator who accepts the drift.
      const missing = [];
      for (const t of created) {
        const ex = await migrationDb.execute(sql`SELECT to_regclass(${`public.${t}`}) AS t`);
        if (!Boolean((ex.rows[0] as { t: string | null } | undefined)?.t)) missing.push(t);
      }
      if (missing.length > 0) {
        console.log(`[db] ${e.tag} missing tables [${missing.join(", ")}] — running for real`);
        continue;
      }
      throw new Error(
        `database predates versioned migrations and every ${e.tag} table exists, but column drift cannot be ruled out — ` +
        `rebuild the database (drop schema, then boot to re-migrate) or reconcile with drizzle-kit push.`,
      );
    }
    if (e.probe === null) continue;
    const exists = await migrationDb.execute(sql`SELECT to_regclass(${`public.${e.probe}`}) AS t`);
    if (Boolean((exists.rows[0] as { t: string | null } | undefined)?.t)) {
      await migrationDb.execute(sql`
        INSERT INTO ${sql.raw(JOURNAL)} (hash, created_at)
        VALUES (${e.hash}, ${e.when + i})
      `);
      adoptedCount++;
    } else {
      console.log(`[db] migration object '${e.probe}' missing — leaving its journal entry open so it runs for real`);
    }
  }
  return adoptedCount > 0;
}

if (process.argv[1] && process.argv[1].endsWith("migrate.ts")) {
  runMigrations()
    .then(() => {
      console.log("[db] migrations applied");
      process.exit(0);
    })
    .catch((err) => {
      console.error("[db] migration failed:", err);
      process.exit(1);
    });
}
