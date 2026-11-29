# Contributing to Forge

## Setup

```bash
pnpm install
createdb forge
pnpm db:migrate && pnpm seed
pnpm dev          # http://localhost:3000
```

## Before you send anything

`pnpm check` runs the full gate — typecheck, production build, dependency
audit, and all 126 tests. It must be green.

Tests boot real servers and drive real `git`; you need local Postgres
(and a free port range 3105–3109 for the e2e suites).

## Conventions

- **One authz module.** Never inline a visibility/membership check —
  extend `server/authz.ts` so pages, routes, transports, and SSE stay in
  one policy. Reviewers specifically diff for this.
- **Git only through `@forge/git`.** Typed wrappers, argv arrays, never
  shell strings; attacker-influenced values are dash-rejected and passed
  after `--`/`-e` separators. Add a timeout if the call can hang.
- **Schema changes ship as migrations.** `pnpm db:generate`, then verify
  the generated SQL by hand. The runner adopts push-era databases only
  when per-object verification passes — ALTER-only migrations must run
  for real and are never adopted.
- **Every feature lands with an e2e test** against the real server.
  The suite is the product's definition of done (see README §Verified
  behavior for the tone).
- **Audit sensitive actions** via `recordAudit` — fire-and-forget, never
  blocks the request.
- **UI**: server components query `server/api.ts` directly; client
  islands stay small, fetch JSON routes, and use `useEffect` for loads
  (never render-phase fetches). Match the existing dark-first tokens in
  `globals.css`.

## Security reports

Label issues `security` — see docs/SECURITY.md. Do not open public PRs
for exploitable findings before triage.

## Commit style

`type(scope): summary` — `feat(prs): …`, `fix(security): …`,
`docs: …`. Keep commits reviewable; the history doubles as the
changelog.
