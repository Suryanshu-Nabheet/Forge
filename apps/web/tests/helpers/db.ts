// Shared test DSN helpers: derive the Postgres base URL from the
// environment (FORGE_TEST_DATABASE_URL or DATABASE_URL) instead of
// hardcoding a machine-local username, so the suite runs anywhere.
//
// The base URL is a connection to the "postgres" admin DB — used to
// drop/create test databases. Test databases themselves are addressed as
// <base>/<test_db_name>.

function databaseDsn(database: string): string {
  const fromEnv = process.env.FORGE_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
  if (fromEnv) {
    const url = new URL(fromEnv);
    url.pathname = `/${database}`;
    return url.toString();
  }

  const user = encodeURIComponent(process.env.PGUSER ?? process.env.USER ?? "postgres");
  const password = process.env.PGPASSWORD
    ? `:${encodeURIComponent(process.env.PGPASSWORD)}`
    : "";
  const rawHost = process.env.PGHOST ?? "localhost";
  const host = rawHost.includes(":") && !rawHost.startsWith("[") ? `[${rawHost}]` : rawHost;
  const port = process.env.PGPORT ?? "5432";
  return `postgresql://${user}${password}@${host}:${port}/${database}`;
}

/** Base DSN for the administrative database used to create test databases. */
export function adminDsn(): string {
  return databaseDsn("postgres");
}

/** DSN for a specific test database. */
export function testDbDsn(dbName: string): string {
  return databaseDsn(dbName);
}
