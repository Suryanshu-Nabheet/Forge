#!/usr/bin/env bash
# Bootstrap a local Forge development environment.
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/common.sh
source "$SCRIPT_DIR/lib/common.sh"
# shellcheck source=lib/env.sh
source "$SCRIPT_DIR/lib/env.sh"
# shellcheck source=lib/postgres.sh
source "$SCRIPT_DIR/lib/postgres.sh"

usage() {
  cat <<'EOF'
Usage: pnpm bootstrap [options]
       ./scripts/setup.sh [options]

Prepare a local Forge checkout: install dependencies, create .env, create the
PostgreSQL database, apply migrations, seed demo data, and optionally install
the Chromium browser used by the browser tests.

Options:
  --db-url URL        PostgreSQL URL to configure (writes DATABASE_URL to .env)
  --force-env         Recreate .env from .env.example (saves the old file as .env.backup)
  --no-install        Skip pnpm install
  --no-db             Skip database creation, migrations, and seeding
  --no-seed           Skip demo data seeding
  --with-browser      Install Playwright Chromium for browser tests
  -h, --help          Show this help

Environment overrides:
  DATABASE_URL         Used when set; takes precedence over .env
  FORGE_DEMO_PASSWORD  Demo account password used by pnpm seed
EOF
}

create_env_from_example() {
  local source_file="$1"
  local target_file="$2"
  node -e '
    const fs = require("node:fs");
    const [sourceFile, targetFile] = process.argv.slice(1);
    const user = process.env.USER || process.env.LOGNAME || "postgres";
    const contents = fs.readFileSync(sourceFile, "utf8").replaceAll("$USER", user);
    fs.writeFileSync(targetFile, contents, { mode: 0o600 });
  ' "$source_file" "$target_file"
}

INSTALL=1
SETUP_DB=1
SEED=1
BROWSER=0
FORCE_ENV=0
DB_URL_ARG=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    -h|--help) usage; exit 0 ;;
    --db-url)
      [[ $# -ge 2 ]] || forge_die "--db-url requires a value"
      DB_URL_ARG="$2"
      shift 2
      ;;
    --db-url=*)
      DB_URL_ARG="${1#*=}"
      shift
      ;;
    --force-env) FORCE_ENV=1; shift ;;
    --no-install) INSTALL=0; shift ;;
    --no-db) SETUP_DB=0; shift ;;
    --no-seed) SEED=0; shift ;;
    --with-browser) BROWSER=1; shift ;;
    *) forge_die "unknown option: $1 (use --help)" ;;
  esac
done

forge_require_node
forge_require_pnpm
forge_require_command git

if [[ -n "$DB_URL_ARG" ]]; then
  forge_db_name "$DB_URL_ARG" >/dev/null || forge_die "--db-url is not a valid PostgreSQL URL"
fi

ENV_FILE="$FORGE_ROOT/.env"
if [[ ! -f "$ENV_FILE" ]]; then
  create_env_from_example "$FORGE_ROOT/.env.example" "$ENV_FILE"
  forge_info "created .env from .env.example"
elif [[ "$FORCE_ENV" -eq 1 ]]; then
  cp "$ENV_FILE" "$ENV_FILE.backup"
  create_env_from_example "$FORGE_ROOT/.env.example" "$ENV_FILE"
  forge_info "recreated .env from .env.example (previous saved as .env.backup)"
fi

if [[ -n "$DB_URL_ARG" ]]; then
  forge_set_env_var "$ENV_FILE" DATABASE_URL "$DB_URL_ARG"
  export DATABASE_URL="$DB_URL_ARG"
fi
forge_load_env "$FORGE_ROOT" "$ENV_FILE"

if [[ "$INSTALL" -eq 1 ]]; then
  forge_info "installing dependencies with pnpm…"
  (cd "$FORGE_ROOT" && pnpm install --frozen-lockfile)
else
  forge_info "skipping dependency install"
fi

DB_NAME=""
if [[ "$SETUP_DB" -eq 1 ]]; then
  if [[ -z "${DATABASE_URL:-}" ]]; then
    DATABASE_URL="postgresql://${USER:-postgres}@localhost:5432/forge"
    forge_set_env_var "$ENV_FILE" DATABASE_URL "$DATABASE_URL"
    forge_info "wrote the default DATABASE_URL to .env"
  fi
  export DATABASE_URL
  forge_require_command psql "install PostgreSQL client tools and make sure PostgreSQL is running"

  DB_NAME="$(forge_db_name "$DATABASE_URL")" || forge_die "DATABASE_URL is not a valid PostgreSQL URL"
  ADMIN_URL="$(forge_admin_db_url "$DATABASE_URL")" || forge_die "DATABASE_URL is not a valid PostgreSQL URL"

  if ! admin_error="$(psql "$ADMIN_URL" -v ON_ERROR_STOP=1 -tAc 'SELECT 1' 2>&1)"; then
    forge_die "cannot connect to PostgreSQL at $(forge_redact_url "$ADMIN_URL")
  ${admin_error:-connection failed}
  Start PostgreSQL, or pass --db-url / set DATABASE_URL to a reachable server."
  fi

  if forge_database_exists "$ADMIN_URL" "$DB_NAME"; then
    forge_info "database '$DB_NAME' already exists"
  else
    psql "$ADMIN_URL" -v ON_ERROR_STOP=1 -q -c "CREATE DATABASE \"$DB_NAME\";" \
      || forge_die "failed to create database '$DB_NAME'"
    forge_info "created database '$DB_NAME'"
  fi

  forge_info "applying database migrations…"
  (cd "$FORGE_ROOT" && pnpm db:migrate) \
    || forge_die "database migrations failed"

  if [[ "$SEED" -eq 1 ]]; then
    if [[ "${NODE_ENV:-}" == "production" ]]; then
      forge_warn "NODE_ENV=production disables demo seeding; skipping seed"
    else
      forge_info "seeding demo data (acme/iris)…"
      (cd "$FORGE_ROOT" && pnpm seed) \
        || forge_die "demo seeding failed"
    fi
  else
    forge_info "skipping demo data seeding"
  fi
else
  forge_info "skipping database setup"
fi

if [[ "$BROWSER" -eq 1 ]]; then
  forge_info "installing Chromium for browser tests…"
  (cd "$FORGE_ROOT" && pnpm test:browser:install) \
    || forge_die "Chromium installation failed"
fi

cat <<EOF

[setup] done.
  .env:     $ENV_FILE
  database: ${DB_NAME:-not configured}
  storage:  $(forge_resolve_storage_root)

Next steps:
  pnpm check:env # verify your environment
  pnpm dev       # start Forge at http://localhost:${FORGE_PORT:-3000}
  pnpm check     # run the full quality gate
EOF
