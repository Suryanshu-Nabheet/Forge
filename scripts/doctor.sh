#!/usr/bin/env bash
# Check local prerequisites, configuration, and optional services.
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
Usage: pnpm check:env
       ./scripts/doctor.sh [--help]

Verify Node.js, pnpm, git, PostgreSQL, the application schema, storage paths,
and optional Redis/Docker/Chromium setup. Exits non-zero when a required check
fails.
EOF
}

if [[ $# -gt 0 ]]; then
  case "$1" in
    -h|--help) usage; exit 0 ;;
    *) forge_die "unknown option: $1 (use --help)" ;;
  esac
fi

forge_load_env "$FORGE_ROOT"

FAILURES=0
WARNINGS=0
section() { printf '\n%s\n' "$*"; }
check_ok() { printf '  ok    %s\n' "$*"; }
check_warn() { printf '  warn  %s\n' "$*"; WARNINGS=$((WARNINGS + 1)); }
check_fail() { printf '  fail  %s\n' "$*"; FAILURES=$((FAILURES + 1)); }
check_info() { printf '  info  %s\n' "$*"; }

section "Runtime"
if command -v node >/dev/null 2>&1; then
  NODE_MAJOR="$(forge_node_major)"
  if [[ "$NODE_MAJOR" -ge 22 ]]; then
    check_ok "Node.js $(node --version)"
  else
    check_fail "Node.js 22 or newer is required (found $(node --version))"
  fi
else
  check_fail "node was not found — install Node.js 22 or newer"
fi

if command -v pnpm >/dev/null 2>&1; then
  check_ok "pnpm $(pnpm --version)"
else
  check_fail "pnpm was not found — enable Corepack with 'corepack enable'"
fi

if command -v git >/dev/null 2>&1; then
  check_ok "$(git --version)"
else
  check_fail "git was not found — Git is required for repositories and tests"
fi

section "Configuration"
if [[ -f "$FORGE_ROOT/.env" ]]; then
  check_ok ".env found"
else
  check_warn "no .env file — run 'pnpm bootstrap' to create one (defaults still apply)"
fi

if [[ -d "$FORGE_ROOT/node_modules" && -d "$FORGE_ROOT/apps/web/node_modules" ]]; then
  check_ok "workspace dependencies are installed"
else
  check_warn "dependencies are not installed — run 'pnpm install' or 'pnpm bootstrap'"
fi

if [[ -z "${DATABASE_URL:-}" ]]; then
  DATABASE_URL="postgresql://${USER:-postgres}@localhost:5432/forge"
  check_warn "DATABASE_URL is not set — checking the default local database"
else
  check_ok "DATABASE_URL is set"
fi

STORAGE_ROOT="$(forge_resolve_storage_root)"
if [[ -d "$STORAGE_ROOT" ]]; then
  if [[ -w "$STORAGE_ROOT" ]]; then
    check_ok "storage root is writable: $STORAGE_ROOT"
  else
    check_fail "storage root is not writable: $STORAGE_ROOT"
  fi
else
  STORAGE_PARENT="$STORAGE_ROOT"
  while [[ ! -d "$STORAGE_PARENT" && "$STORAGE_PARENT" != "/" ]]; do
    STORAGE_PARENT="$(dirname "$STORAGE_PARENT")"
  done
  if [[ -w "$STORAGE_PARENT" ]]; then
    check_ok "storage root will be created at $STORAGE_ROOT"
  else
    check_fail "cannot create storage root at $STORAGE_ROOT (parent is not writable)"
  fi
fi

section "PostgreSQL"
DB_URL_FOR_CHECKS="$DATABASE_URL"
if ! command -v psql >/dev/null 2>&1; then
  check_fail "psql was not found — install PostgreSQL client tools"
elif DB_NAME="$(forge_db_name "$DB_URL_FOR_CHECKS" 2>/dev/null)" \
  && ADMIN_URL="$(forge_admin_db_url "$DB_URL_FOR_CHECKS" 2>/dev/null)"; then
  if psql "$ADMIN_URL" -v ON_ERROR_STOP=1 -tAc 'SELECT 1' >/dev/null 2>&1; then
    check_ok "PostgreSQL server is reachable"
    if psql "$DB_URL_FOR_CHECKS" -v ON_ERROR_STOP=1 -tAc 'SELECT 1' >/dev/null 2>&1; then
      check_ok "database '$DB_NAME' exists and accepts connections"
      SCHEMA_TABLE="$(psql "$DB_URL_FOR_CHECKS" -tAc "SELECT to_regclass('public.repositories')" 2>/dev/null | tr -d '[:space:]' || true)"
      if [[ "$SCHEMA_TABLE" == "repositories" || "$SCHEMA_TABLE" == "public.repositories" ]]; then
        check_ok "schema is initialized"
        APPLIED="$(psql "$DB_URL_FOR_CHECKS" -tAc 'SELECT count(*) FROM drizzle.__drizzle_migrations' 2>/dev/null | tr -d '[:space:]' || true)"
        EXPECTED=""
        if command -v node >/dev/null 2>&1; then
          EXPECTED="$(node -e 'const journal = require(process.argv[1]); process.stdout.write(String(journal.entries.length));' "$FORGE_ROOT/apps/web/drizzle/meta/_journal.json" 2>/dev/null || true)"
        fi
        if [[ "$APPLIED" =~ ^[0-9]+$ && "$EXPECTED" =~ ^[0-9]+$ ]]; then
          if [[ "$APPLIED" -lt "$EXPECTED" ]]; then
            check_fail "database has $APPLIED of $EXPECTED migrations — run 'pnpm db:migrate'"
          else
            check_ok "migrations applied ($APPLIED/$EXPECTED)"
          fi
        fi
        CUBE_INSTALLED="$(psql "$DB_URL_FOR_CHECKS" -tAc "SELECT count(*) FROM pg_extension WHERE extname = 'cube'" 2>/dev/null | tr -d '[:space:]' || true)"
        if [[ "$CUBE_INSTALLED" == "1" ]]; then
          check_ok "cube extension is enabled (semantic search)"
        elif [[ "$(psql "$DB_URL_FOR_CHECKS" -tAc "SELECT count(*) FROM pg_available_extensions WHERE name = 'cube'" 2>/dev/null | tr -d '[:space:]' || true)" == "1" ]]; then
          check_warn "cube extension is available but not enabled — run 'pnpm db:migrate'"
        else
          check_fail "the cube extension is not available on this PostgreSQL server (required for semantic search)"
        fi
      else
        check_fail "schema is not initialized — run 'pnpm db:migrate' or 'pnpm bootstrap'"
      fi
    else
      check_fail "database '$DB_NAME' is missing or unreachable — run 'pnpm bootstrap'"
    fi
  else
    check_fail "cannot connect to PostgreSQL at $(forge_redact_url "$ADMIN_URL") — start PostgreSQL or check DATABASE_URL"
  fi
else
  check_fail "DATABASE_URL is not a valid PostgreSQL URL"
fi

section "Tests"
TEST_ADMIN_URL="${FORGE_TEST_DATABASE_URL:-}"
if [[ -z "$TEST_ADMIN_URL" ]] && command -v node >/dev/null 2>&1; then
  TEST_ADMIN_URL="$(forge_admin_db_url "$DB_URL_FOR_CHECKS" 2>/dev/null || true)"
fi
if command -v psql >/dev/null 2>&1 && [[ -n "$TEST_ADMIN_URL" ]]; then
  if psql "$TEST_ADMIN_URL" -v ON_ERROR_STOP=1 -tAc 'SELECT 1' >/dev/null 2>&1; then
    check_ok "test admin connection works"
    TEST_PRIVS="$(psql "$TEST_ADMIN_URL" -v ON_ERROR_STOP=1 -tAc 'SELECT rolsuper OR rolcreatedb FROM pg_roles WHERE rolname = current_user' 2>/dev/null | tr -d '[:space:]' || true)"
    if [[ "$TEST_PRIVS" == "t" ]]; then
      check_ok "test admin role can create databases"
    elif [[ "$TEST_PRIVS" == "f" ]]; then
      check_warn "test admin role cannot create databases — grant CREATEDB or use a superuser role"
    fi
  else
    check_warn "test admin connection failed — set FORGE_TEST_DATABASE_URL to an admin database"
  fi
else
  check_warn "could not verify the test admin connection (psql or DATABASE_URL missing)"
fi

if [[ -x /usr/bin/chromium ]]; then
  check_ok "system Chromium is available for browser tests"
elif command -v node >/dev/null 2>&1; then
  CHROMIUM_PATH="$(cd "$FORGE_ROOT/apps/web" && node --input-type=module -e "import { chromium } from '@playwright/test'; process.stdout.write(chromium.executablePath());" 2>/dev/null || true)"
  if [[ -n "$CHROMIUM_PATH" && -x "$CHROMIUM_PATH" ]]; then
    check_ok "Playwright Chromium is installed"
  else
    check_info "Chromium is not installed — run 'pnpm bootstrap --with-browser' or 'pnpm test:browser:install'"
  fi
else
  check_info "Chromium check skipped (node not found)"
fi

section "Optional services"
if [[ -n "${REDIS_URL:-}" ]]; then
  if command -v redis-cli >/dev/null 2>&1 \
    && redis-cli -u "$REDIS_URL" --no-auth-warning ping 2>/dev/null | grep -q PONG; then
    check_ok "Redis is reachable"
  elif command -v node >/dev/null 2>&1; then
    if node -e '
      const net = require("node:net");
      const url = new URL(process.env.REDIS_URL);
      const socket = net.createConnection({ host: url.hostname, port: Number(url.port || 6379) });
      const timer = setTimeout(() => { socket.destroy(); process.exit(1); }, 2000);
      socket.once("connect", () => { clearTimeout(timer); socket.end(); process.exit(0); });
      socket.once("error", () => { clearTimeout(timer); process.exit(1); });
    ' 2>/dev/null; then
      check_ok "Redis is reachable"
    else
      check_warn "REDIS_URL is set but Redis is not reachable"
    fi
  else
    check_warn "REDIS_URL is set but Redis could not be checked"
  fi
else
  check_info "Redis is not configured (optional: shared rate limits, SSE quota, and fanout)"
fi

if command -v docker >/dev/null 2>&1; then
  if docker info >/dev/null 2>&1; then
    check_ok "Docker daemon is available (optional: previews and build checks)"
  else
    check_info "Docker is installed but the daemon is not reachable (optional)"
  fi
else
  check_info "Docker is not installed (optional: previews and build checks)"
fi

printf '\n'
if [[ "$FAILURES" -gt 0 ]]; then
  forge_error "$FAILURES required check(s) failed"
  exit 1
fi
if [[ "$WARNINGS" -gt 0 ]]; then
  forge_info "doctor finished with $WARNINGS warning(s)"
else
  forge_info "all checks passed"
fi
