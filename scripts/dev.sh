#!/usr/bin/env bash
# Forge dev boot: single process (web + git HTTP + SSH + worker).
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/common.sh
source "$SCRIPT_DIR/lib/common.sh"
# shellcheck source=lib/env.sh
source "$SCRIPT_DIR/lib/env.sh"

forge_load_env "$FORGE_ROOT"

cd "$FORGE_ROOT"
: "${DATABASE_URL:=postgresql://${USER:-postgres}@localhost:5432/forge}"
export DATABASE_URL
export FORGE_PORT="${FORGE_PORT:-3000}"
export FORGE_STORAGE_ROOT="${FORGE_STORAGE_ROOT:-$FORGE_ROOT/apps/web/data}"
# Keep Next's mutable development output separate from production builds.
export FORGE_NEXT_DIST_DIR="${FORGE_NEXT_DIST_DIR:-.next-dev}"

if ! command -v psql >/dev/null 2>&1; then
  echo "[dev] psql not found — install PostgreSQL client tools or run 'pnpm check:env'" >&2
  exit 1
fi

if ! psql "$DATABASE_URL" -tAc "SELECT 1" >/dev/null 2>&1; then
  echo "[dev] database unreachable — run 'pnpm bootstrap' (or create it first: createdb forge)" >&2
  exit 1
fi

if ! psql "$DATABASE_URL" -tAc "SELECT to_regclass('public.repositories')" 2>/dev/null | grep -q repositories; then
  echo "[dev] schema missing — running migrations…"
  (cd "$FORGE_ROOT/apps/web" && pnpm db:migrate)
fi

echo "[dev] booting on http://localhost:$FORGE_PORT (storage: $FORGE_STORAGE_ROOT)"
exec pnpm --filter @forge/web dev
