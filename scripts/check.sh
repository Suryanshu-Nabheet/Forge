#!/usr/bin/env bash
# Full quality gate: lint, typecheck, workspace production build, complete suite,
# dependency audit. Browser workflows run separately in CI.
set -euo pipefail
cd "$(dirname "$0")/.."

echo "== lint =="
pnpm lint

echo "== typecheck =="
pnpm typecheck

echo "== workspace production build =="
pnpm build

echo "== dependency audit =="
pnpm audit --prod

echo "== test suite (needs local Postgres) =="
(cd apps/web && pnpm test)

echo ""
echo "ALL GATES GREEN"
