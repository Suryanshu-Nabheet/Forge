#!/usr/bin/env bash
# Full quality gate: typecheck, production build, complete test suite,
# dependency audit. What CI would run.
set -euo pipefail
cd "$(dirname "$0")/.."

echo "== typecheck =="
pnpm typecheck

echo "== production build =="
pnpm --filter @forge/web exec next build

echo "== dependency audit =="
pnpm audit --prod

echo "== test suite (needs local Postgres) =="
(cd apps/web && pnpm test)

echo ""
echo "ALL GATES GREEN"
