export const BROWSER_TEST_DB = process.env.FORGE_BROWSER_TEST_DB ?? "forge_browser_e2e";

function sourceDatabaseUrl(): URL {
  const source = process.env.FORGE_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!source) {
    throw new Error("Set FORGE_TEST_DATABASE_URL or DATABASE_URL to a PostgreSQL admin connection before running browser tests.");
  }
  return new URL(source);
}

export function browserDatabaseUrl(): string {
  if (!/^forge_browser_[a-z0-9_]+$/i.test(BROWSER_TEST_DB)) {
    throw new Error(`Browser test database name must start with forge_browser_: ${BROWSER_TEST_DB}`);
  }
  const url = sourceDatabaseUrl();
  const sourceDatabase = decodeURIComponent(url.pathname.replace(/^\/+/, ""));
  if (sourceDatabase === BROWSER_TEST_DB) {
    throw new Error("The browser test database must be different from the database in the source URL.");
  }
  url.pathname = `/${BROWSER_TEST_DB}`;
  return url.toString();
}

export function browserAdminDatabaseUrl(): string {
  const url = sourceDatabaseUrl();
  url.pathname = "/postgres";
  return url.toString();
}
