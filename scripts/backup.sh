#!/usr/bin/env bash
# Back up Forge's Postgres database and Git repositories as one named pair.
# Pause the web and worker processes for a consistent cross-store snapshot.
#
# Usage: FORGE_STORAGE_ROOT=/data DATABASE_URL=... ./scripts/backup.sh [outdir]
#        pnpm backup [--] [outdir]
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/common.sh
source "$SCRIPT_DIR/lib/common.sh"
# shellcheck source=lib/env.sh
source "$SCRIPT_DIR/lib/env.sh"

if [[ "${1:-}" == "-h" || "${1:-}" == "--help" ]]; then
  cat <<'EOF'
Usage: pnpm backup [outdir]
       ./scripts/backup.sh [outdir]

Create a consistent paired backup of the PostgreSQL database and
FORGE_STORAGE_ROOT (bare repositories + SSH host key). Stop web/worker
processes first so the two halves match. Values from .env are loaded
automatically; exported environment variables take precedence.
EOF
  exit 0
fi

forge_load_env "$FORGE_ROOT"

STORAGE_ROOT="${FORGE_STORAGE_ROOT:?FORGE_STORAGE_ROOT must be set}"
STORAGE_ROOT="$(forge_resolve_storage_root)"
DATABASE_URL="${DATABASE_URL:?DATABASE_URL must be set}"
OUTDIR="${1:-./backups}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)-$$"

for tool in pg_dump gzip tar; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "[backup] required command not found: $tool" >&2
    exit 1
  fi
done

if [[ ! -d "$STORAGE_ROOT/repos" ]]; then
  echo "[backup] repository directory not found: $STORAGE_ROOT/repos" >&2
  exit 1
fi

mkdir -p -- "$OUTDIR"
OUTDIR="$(cd "$OUTDIR" && pwd)"
STAGING_DIR="$(mktemp -d "$OUTDIR/.forge-backup-$STAMP.XXXXXXXX")"
cleanup() {
  rm -rf -- "$STAGING_DIR"
}
trap cleanup EXIT

DB_FILE="db-$STAMP.sql.gz"
REPOS_FILE="repos-$STAMP.tar.gz"
COMPLETE_FILE="backup-$STAMP.complete"

echo "[backup] dumping database…"
pg_dump --no-owner --no-privileges "$DATABASE_URL" | gzip > "$STAGING_DIR/$DB_FILE"

echo "[backup] archiving repositories and SSH host key from ${STORAGE_ROOT}…"
STORAGE_ENTRIES=(repos)
for entry in ssh_host_ed25519_key ssh_host_ed25519_key.pub; do
  if [[ -f "$STORAGE_ROOT/$entry" ]]; then
    STORAGE_ENTRIES+=("$entry")
  fi
done
tar -czf "$STAGING_DIR/$REPOS_FILE" -C "$STORAGE_ROOT" "${STORAGE_ENTRIES[@]}"

# Publish a completion marker only after both halves have been moved into
# place. Restore tooling should select only pairs with this marker.
mv -- "$STAGING_DIR/$DB_FILE" "$OUTDIR/$DB_FILE"
mv -- "$STAGING_DIR/$REPOS_FILE" "$OUTDIR/$REPOS_FILE"
printf 'database=%s\nrepositories=%s\n' "$DB_FILE" "$REPOS_FILE" > "$STAGING_DIR/$COMPLETE_FILE"
mv -- "$STAGING_DIR/$COMPLETE_FILE" "$OUTDIR/$COMPLETE_FILE"

echo "[backup] done: $OUTDIR/$DB_FILE + $OUTDIR/$REPOS_FILE"
cat <<NOTE
Restore order (on a fresh host; use the matching backup-$STAMP.complete marker):
  1. Pause writes: docker compose stop web (also stop any separate worker)
  2. Restore storage: tar -xzf $REPOS_FILE -C \$FORGE_STORAGE_ROOT
  3. Restore DB: gunzip -c $DB_FILE | psql --set ON_ERROR_STOP=on \$DATABASE_URL
     DATABASE_URL must point to an empty, existing database.
  4. Restart: docker compose up -d web (migrations run on startup)
NOTE
