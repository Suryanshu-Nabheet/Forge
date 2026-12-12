# Contributing to Forge

## Setup

```bash
pnpm install
createdb forge
pnpm db:migrate && pnpm seed
pnpm dev          # http://localhost:3000
```

## Before you send anything

`pnpm check` runs lint and workspace type checking, builds all workspace
packages, audits production dependencies, and runs the complete unit/integration
suite.
Keep this command green before submitting a change. The suite size can change;
the test runner output is the source of truth for the current count.

Tests boot real servers and drive real `git`. They create and drop isolated
databases named `forge_*`, so use a disposable PostgreSQL instance and an admin
connection through `FORGE_TEST_DATABASE_URL`. The cross-process Redis SSE test
also runs when `FORGE_TEST_REDIS_URL` points to a disposable Redis instance.
The end-to-end suites need free ports 3105–3109. For example:

```bash
FORGE_TEST_DATABASE_URL=postgresql://forge:forge@localhost:5432/postgres pnpm check
```

Set `FORGE_TEST_REDIS_URL=redis://localhost:6379/0` to enable Redis-backed
cross-process coverage. CI starts PostgreSQL and Redis services for the gate.

The Chromium browser suite builds and starts the production app, then exercises
the main user flows in a real browser. Install its browser once with
`pnpm test:browser:install`, then run it with:

```bash
FORGE_TEST_DATABASE_URL=postgresql://forge:forge@localhost:5432/postgres pnpm test:browser
```

CI runs both `pnpm check` and the browser suite against PostgreSQL 17, with Redis
enabled for multi-process SSE and shared rate-limit coverage.

## Agent pull-request automation

The `Forge autonomous checks` workflow runs the full quality gate and browser
suite for pull requests targeting `main`. It requests GitHub auto-merge only
when the exact tested commit is still the head of an open, non-draft pull
request carrying the `agent-automerge` label. Pull requests that change files
under `.github/workflows/` always need manual review. GitHub's own auto-merge,
branch-protection, and required-review settings remain in control; the workflow
does not bypass them. The PR code-checking job has read-only repository access.

## Updating GitHub Actions

Workflow actions use full commit SHAs so a release tag cannot silently move to
different code. To update one, choose a reviewed release tag from its upstream
repository and resolve it to a commit, for example:

```bash
git ls-remote https://github.com/actions/checkout.git \
  'refs/tags/v4.2.2' 'refs/tags/v4.2.2^{}'
```

Use the peeled `^{}` commit when the tag is annotated; for a lightweight tag,
use its single SHA. Check the release and commit in the expected upstream
repository, then update the full SHA and version comment in both workflow files
where the action appears. Never replace the SHA with a branch or major-version
tag.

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
