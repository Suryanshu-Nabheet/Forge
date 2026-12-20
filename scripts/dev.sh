#!/usr/bin/env bash
# Forge dev boot: single process (web + git HTTP + SSH + worker).
set -euo pipefail
cd "$(dirname "$0")/.."

: "${DATABASE_URL:=postgresql://$USER@localhost:5432/forge}"
export DATABASE_URL
export FORGE_PORT="${FORGE_PORT:-3000}"
export FORGE_STORAGE_ROOT="${FORGE_STORAGE_ROOT:-$PWD/apps/web/data}"
# Keep Next's mutable development output separate from production builds.
export FORGE_NEXT_DIST_DIR="${FORGE_NEXT_DIST_DIR:-.next-dev}"

if ! psql "$DATABASE_URL" -tAc "SELECT 1" >/dev/null 2>&1; then
  echo "[dev] database unreachable — create it first:" >&2
  echo "  createdb forge" >&2
  exit 1
fi

if ! psql "$DATABASE_URL" -tAc "SELECT to_regclass('public.repositories')" 2>/dev/null | grep -q repositories; then
  echo "[dev] schema missing — running migrations…"
  (cd apps/web && pnpm db:migrate)
fi

echo "[dev] booting on http://localhost:$FORGE_PORT (storage: $FORGE_STORAGE_ROOT)"
exec pnpm --filter @forge/web dev
