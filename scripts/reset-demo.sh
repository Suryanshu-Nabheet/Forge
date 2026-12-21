#!/usr/bin/env bash
# Drop + rebuild the dev DB from migrations, then seed demo data.
# DANGER: wipes the named database. Defaults to the database in DATABASE_URL
# (or the local dev database `forge`).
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
Usage: pnpm demo:reset [--yes] [database]
       ./scripts/reset-demo.sh [--yes] [database]

Drop the selected database, recreate it, apply migrations, and reseed the
acme/iris demo data. Storage under FORGE_STORAGE_ROOT is left in place.
Pass --yes (-y) to skip the confirmation prompt.
EOF
}

YES=0
DB_ARG=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    -h|--help) usage; exit 0 ;;
    -y|--yes) YES=1; shift ;;
    -*) forge_die "unknown option: $1 (use --help)" ;;
    *)
      [[ -z "$DB_ARG" ]] || forge_die "unexpected argument: $1"
      DB_ARG="$1"
      shift
      ;;
  esac
done

forge_load_env "$FORGE_ROOT"

if [[ -n "$DB_ARG" ]]; then
  if [[ -n "${DATABASE_URL:-}" ]]; then
    DATABASE_URL="$(forge_db_url_for_name "$DATABASE_URL" "$DB_ARG")" \
      || forge_die "invalid database name: $DB_ARG"
  else
    DATABASE_URL="postgresql://${USER:-postgres}@localhost:5432/$DB_ARG"
  fi
else
  : "${DATABASE_URL:=postgresql://${USER:-postgres}@localhost:5432/forge}"
fi
export DATABASE_URL

DB_NAME="$(forge_db_name "$DATABASE_URL")" || forge_die "DATABASE_URL is not a valid PostgreSQL URL"
ADMIN_URL="$(forge_admin_db_url "$DATABASE_URL")" || forge_die "DATABASE_URL is not a valid PostgreSQL URL"

if [[ "$YES" -ne 1 ]]; then
  if ! read -r -p "Rebuild database '$DB_NAME' from scratch? All data will be lost. [y/N] " reply; then
    echo "aborted"
    exit 1
  fi
  [[ "$reply" =~ ^[Yy]$ ]] || { echo "aborted"; exit 1; }
fi

if ! admin_error="$(psql "$ADMIN_URL" -v ON_ERROR_STOP=1 -tAc 'SELECT 1' 2>&1)"; then
  forge_die "cannot connect to PostgreSQL at $(forge_redact_url "$ADMIN_URL")
  ${admin_error:-connection failed}"
fi

psql "$ADMIN_URL" -v ON_ERROR_STOP=1 -q \
  -c "DROP DATABASE IF EXISTS \"$DB_NAME\" WITH (FORCE);" \
  -c "CREATE DATABASE \"$DB_NAME\";"
(cd "$FORGE_ROOT" && pnpm db:migrate)
(cd "$FORGE_ROOT" && pnpm seed)
echo "[reset] done — demo data seeded."
