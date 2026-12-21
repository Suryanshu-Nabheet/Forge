#!/usr/bin/env bash
# Full quality gate: lint, typecheck, production build, dependency audit,
# application tests, and the separately reported recovery suite.
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/common.sh
source "$SCRIPT_DIR/lib/common.sh"
# shellcheck source=lib/env.sh
source "$SCRIPT_DIR/lib/env.sh"

forge_load_env "$FORGE_ROOT"
cd "$FORGE_ROOT"

echo "== lint =="
pnpm lint

echo "== typecheck =="
pnpm typecheck

echo "== workspace production build =="
pnpm build

echo "== dependency audit =="
pnpm audit --prod

echo "== application unit and integration tests (needs local Postgres) =="
(cd apps/web && pnpm exec vitest run --exclude tests/e2e-recovery.test.ts)

echo "== recovery tests (database + Git backup/restore) =="
pnpm test:recovery

echo ""
echo "ALL GATES GREEN"
