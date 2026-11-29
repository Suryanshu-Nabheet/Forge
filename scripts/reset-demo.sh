#!/usr/bin/env bash
# Drop + rebuild the dev DB from migrations, then seed demo data.
# DANGER: wipes the named database. Defaults to the local dev DB.
set -euo pipefail
cd "$(dirname "$0")/.."

DB="${1:-forge}"
: "${DATABASE_URL:=postgresql://$USER@localhost:5432/$DB}"
export DATABASE_URL

read -r -p "Rebuild database '$DB' from scratch? All data will be lost. [y/N] " reply
[[ "$reply" =~ ^[Yy]$ ]] || { echo "aborted"; exit 1; }

psql "postgresql://$USER@localhost:5432/postgres" -c "DROP DATABASE IF EXISTS $DB WITH (FORCE);"
psql "postgresql://$USER@localhost:5432/postgres" -c "CREATE DATABASE $DB;"
(cd apps/web && pnpm db:migrate)
FORGE_STORAGE_ROOT="$PWD/apps/web/data" pnpm seed
echo "[reset] done — demo data seeded."
