#!/usr/bin/env bash
# PostgreSQL connection helpers shared by repository scripts.

# Parse and validate DATABASE_URL, writing the database name to stdout.
forge_db_name() {
  node -e '
    const parse = (raw) => {
      let url;
      try {
        url = new URL(raw);
      } catch {
        throw new Error("invalid DATABASE_URL");
      }
      if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
        throw new Error("DATABASE_URL must use the postgres:// or postgresql:// scheme");
      }
      const name = decodeURIComponent(url.pathname.replace(/^\//, ""));
      if (!name) throw new Error("DATABASE_URL must include a database name");
      if (!/^[A-Za-z0-9_][A-Za-z0-9_$-]*$/.test(name)) {
        throw new Error("DATABASE_URL database name contains unsupported characters: " + name);
      }
      return { url, name };
    };
    try {
      process.stdout.write(parse(process.argv[1]).name);
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(1);
    }
  ' "$1"
}

# Write the maintenance URL (`postgres` database on the same server) to stdout.
forge_admin_db_url() {
  node -e '
    const parse = (raw) => {
      let url;
      try {
        url = new URL(raw);
      } catch {
        throw new Error("invalid DATABASE_URL");
      }
      if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
        throw new Error("DATABASE_URL must use the postgres:// or postgresql:// scheme");
      }
      url.pathname = "/postgres";
      return url.toString();
    };
    try {
      process.stdout.write(parse(process.argv[1]));
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(1);
    }
  ' "$1"
}

# Write a DATABASE_URL with the same host/credentials but a different database.
forge_db_url_for_name() {
  node -e '
    const parse = (raw, name) => {
      let url;
      try {
        url = new URL(raw);
      } catch {
        throw new Error("invalid DATABASE_URL");
      }
      if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
        throw new Error("DATABASE_URL must use the postgres:// or postgresql:// scheme");
      }
      if (!/^[A-Za-z0-9_][A-Za-z0-9_$-]*$/.test(name)) {
        throw new Error("database name contains unsupported characters: " + name);
      }
      url.pathname = "/" + name;
      return url.toString();
    };
    try {
      process.stdout.write(parse(process.argv[1], process.argv[2]));
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(1);
    }
  ' "$1" "$2"
}

# Return success when the given database name exists on the server.
forge_database_exists() {
  local admin_url="$1"
  local db_name="$2"
  local result
  result="$(psql "$admin_url" -v ON_ERROR_STOP=1 -tAc "SELECT 1 FROM pg_database WHERE datname = '$db_name'" 2>/dev/null || true)"
  [[ "$result" == "1" ]]
}

# Hide credentials before printing a connection URL in logs or errors.
forge_redact_url() {
  node -e '
    const raw = process.argv[1];
    try {
      const url = new URL(raw);
      if (url.username || url.password) {
        url.username = "***";
        url.password = "";
      }
      process.stdout.write(url.toString());
    } catch {
      process.stdout.write("(invalid URL)");
    }
  ' "$1"
}
