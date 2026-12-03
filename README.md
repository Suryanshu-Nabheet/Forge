# Forge

**An AI-native, self-hosted alternative to GitHub.** Real Git over HTTP and SSH. Pull requests with autonomous review, branch protection, and approvals. Issues that triage themselves. Releases, semantic + literal code search, and resolvable review threads — all in one deployable process.

```
┌─────────────────────────────────────────────────────────────────┐
│  git push ─▶ hook ─▶ auto-PR opens ─▶ AI reviews ─▶ CODEOWNERS │
│  requested ─▶ threads resolved ─▶ approve ─▶ merge ─▶ intent   │
│  auto-closes ─▶ release tagged. Every step, automatic.         │
└─────────────────────────────────────────────────────────────────┘
```

---

## Why Forge

| | GitHub | Forge |
|---|---|---|
| Git hosting | ✅ | ✅ real smart-HTTP + SSH, stock clients |
| PR review + approvals | ✅ | ✅ plus an autonomous AI reviewer on every push |
| Issue triage | labels you set | **labels applied automatically** (security/bug/perf/…) |
| Duplicate detection | manual | **embedding similarity flags near-duplicates at creation** |
| Review assignment | manual / CODEOWNERS | ✅ CODEOWNERS, auto-parsed from the PR head |
| Merge gates | checks | ✅ approval + conflict detection + `Fixes #n` auto-close |
| Deployment | closed SaaS | **one `docker compose up`**, your infra, your data |

## Features

**Git core** — clone/push/pull over HTTP (PAT auth) and SSH (key auth) · branch protection with fast-forward enforcement · branch list with delete · tags · blame view · raw file serving with sandboxed CSP · syntax-highlighted viewer · README rendering · empty-repo onboarding

**Pull requests** — auto-opened from `i{n}-*` intent branches or opened manually · three merge strategies (merge/squash/rebase) · conflict badges before you merge · inline threaded comments with **resolve/reopen** · approvals with author self-review rejection · protection requires ≥1 non-author approval · CODEOWNERS auto-assignment · `Fixes #n` closes issues on merge · live build-log streaming over SSE

**Issues ("intents")** — deterministic **auto-labeling** at creation · **duplicate detection** with similarity scores · assignees · editable labels/title/description · close/reopen state machine · discussion threads · AI implementation plans · branch scaffolding from a plan

**Autonomous AI layer** — every PR push triggers an async reviewer: secret scanning, dangerous-API detection, missing-test analysis, 0–100 risk score, posted inline. Deterministic heuristics by default; Claude when `ANTHROPIC_API_KEY` is set. Semantic code search + repo Q&A with file:line citations, embeddings via any OpenAI-compatible endpoint.

**Collaboration** — orgs, members, roles · stars/watch/forks · notifications inbox with unread badge and a **"needs your review" queue** · webhooks (push/PR/release) with HMAC-SHA256 signing, hardened delivery (DNS-pinned, SSRF-guarded), manual redelivery, per-hook secrets

**Security** — scrypt passwords (versioned params) · sha256-hashed sessions and PATs at rest · TOTP 2FA with replay guard + single-use recovery codes · append-only audit log across 20 sensitive action types · login rate limiting (Redis-shared when `REDIS_URL` is set) · org-scoped authorization on every surface, twice adversarially audited

**Operations** — versioned migrations applied at boot (with safe adoption of pre-migration DBs) · `/healthz` + `/healthz/ready` probes, drain-aware · graceful worker shutdown · table-retention janitor · backup script with documented restore · multi-replica ready (Redis limiter + pub/sub SSE fanout)

## Quickstart

```bash
# Prereqs: Node 22+, pnpm 9+, PostgreSQL
createdb forge

git clone <this repo> forge && cd forge
pnpm install
pnpm db:migrate          # versioned schema
pnpm seed                # demo org, users, branches, PR, and queued checks
pnpm dev                 # web + git transports + worker, one process
```

Open **http://localhost:3000** — demo repo at `/acme/iris`, sign in `ada@acme.dev / password123` (or the password supplied with `FORGE_DEMO_PASSWORD`). Seeding syncs its Git refs into the database, so the demo is ready before the server starts.

```bash
# Push with the seeded PAT and watch the pipeline:
git clone http://localhost:3000/git/acme/iris.git
cd iris && git checkout -b i3-my-feature
echo 'const API_KEY = "sk_live_123"; eval(input);' > oops.ts
git add . && git commit -m "wip" && git push
# → PR auto-opens, the AI reviewer flags the secret + eval in seconds
```

## Commands

| Command | What it does |
|---|---|
| `pnpm dev` | boot everything (web, git HTTP+SSH, in-process worker) |
| `pnpm check` | full quality gate: typecheck → build → audit → tests |
| `pnpm test` | Vitest end-to-end and unit suites |
| `pnpm test:recovery` | PostgreSQL backup/restore, migration, worker retry, crash, and multi-worker checks |
| `pnpm test:browser` | Production-built Chromium UI flows (requires an isolated PostgreSQL admin URL) |
| `pnpm test:browser:install` | Install Playwright Chromium when no system browser is available |
| `pnpm typecheck` | tsc across all 14 workspace packages |
| `pnpm db:generate` | create a migration from schema changes |
| `pnpm db:migrate` | apply pending migrations |
| `pnpm seed` | create or repair the demo data and rotate its Git PAT |
| `pnpm worker` | standalone worker process (production split) |
| `pnpm backup` | paired DB + repo-tree backup archives (pause app for a consistent snapshot) |

Browser tests create a separate database (default `forge_browser_e2e`), run migrations, start the production app, and drop that database after the run. Use a PostgreSQL admin connection that can create and drop databases:

```bash
FORGE_TEST_DATABASE_URL=postgresql://user:password@localhost:5432/postgres pnpm test:browser
```

The default browser port is `3100` (`FORGE_BROWSER_PORT` overrides it). `FORGE_BROWSER_TEST_DB` can change the dedicated database name, which must start with `forge_browser_`. The runner uses `/usr/bin/chromium` when present; otherwise run `pnpm test:browser:install` once to download Playwright's browser.

`pnpm test:recovery` uses throwaway databases for backup/restore and worker recovery checks. Its backup test needs PostgreSQL client tools (`pg_dump` and `psql`); if they are available only inside a database container, set `FORGE_TEST_POSTGRES_CONTAINER` to that container name.

## Configuration

Everything optional except Postgres:

```bash
DATABASE_URL=postgresql://user@host:5432/forge   # required
FORGE_SECRET=…            # AES key for TOTP secrets — set in production
FORGE_EXTERNAL_URL=https://forge.example.com     # behind a proxy
FORGE_STORAGE_ROOT=./data                        # bare repos (volume in prod)
FORGE_PORT=3000 · FORGE_SSH_PORT=2222            # listen ports
FORGE_PREVIEW_EXTERNAL_URL=https://preview.example.com  # HTTPS host for Docker-published preview ports
FORGE_PREVIEW_TLS_CERT=/etc/forge/preview/tls.crt       # required for production previews
FORGE_PREVIEW_TLS_KEY=/etc/forge/preview/tls.key
ANTHROPIC_API_KEY=…                              # Claude review/QA/plans (else deterministic)
REDIS_URL=…                                      # shared limiter + SSE fanout (multi-replica)
FORGE_EMBEDDINGS_URL=…                           # OpenAI-compatible endpoint; index and queries share its model
FORGE_EMBEDDINGS_MODEL=text-embedding-3-small    # set the provider's model name
FORGE_EMBEDDINGS_DIM=1536                        # set the returned vector size; omit to infer it
FORGE_SEARCH_NEIGHBORS=300                       # indexed candidates reranked by exact cosine (max 2000)
FORGE_SEARCH_ANON_PER_MIN=10                     # anonymous searches allowed per process per minute
FORGE_AI_REQUESTS_PER_USER_DAY=100               # authenticated semantic search, Q&A, and plans (UTC day)
FORGE_AI_TOKENS_PER_USER_DAY=100000              # conservative estimated tokens per user and UTC day
FORGE_AI_TIMEOUT_MS=30000                        # Claude and external embedding calls (maximum 120000)
FORGE_WEBHOOK_EGRESS=public|private-allow|allowlist  # hook egress policy
```

Set `FORGE_DEMO_PASSWORD` when running `pnpm seed` to use a different password for the demo accounts. The seed is disabled when `NODE_ENV=production`.

Full list with commentary: [`.env.example`](./.env.example).

## Deploying (self-hosted)

```bash
export FORGE_SECRET="$(openssl rand -hex 32)"
export FORGE_EXTERNAL_URL="https://forge.example.com"
docker compose up -d --build       # app + Postgres 17 + storage volume
docker compose logs -f web         # migrations apply on boot
```

Semantic search migrations enable PostgreSQL's `cube` extension and build a GiST index. The migration also projects existing embeddings, so very large indexes can take longer on first startup. Custom Postgres installations must include the `cube` extension package.

- **Probes**: liveness `GET /healthz`, readiness `GET /healthz/ready` (503 while draining — load balancers stop routing).
- **Topology**: one app replica + optional standalone workers (`pnpm worker`) with a **shared storage volume**. Set `REDIS_URL` and the login limiter + live-log fanout become replica-shared.
- **Webhooks**: default egress `public`; `private-allow` for internal CI; `allowlist` + `FORGE_WEBHOOK_PRIVATE_CIDRS` for surgical control. Delivery is DNS-pinned (rebinding-safe), HMAC-signed.
- **2FA**: `FORGE_SECRET` must be stable across restarts or TOTP enrollment resets.
- **Backups**: `pnpm backup` (see [docs/backup.md](./docs/backup.md) for restore order).

### Live PR previews

When Docker is available, a PR commit with a root `package.json` `start` script launches a live preview with `PORT=3000` and `HOST=0.0.0.0`. The app runs in an isolated network with no internet access, CPU/memory/process limits, and a one-hour access link. Build-only commits still show a build check. Yarn/Bun, private or Git package sources, and repository Dockerfiles receive compatibility guidance instead of a live preview.

Production previews are opt-in because Docker socket access gives Forge control over that daemon. The default Compose file does not mount the socket. To enable previews, set `FORGE_PREVIEW_HOST_WORK_ROOT` to an absolute writable path visible to the Docker host, provide `FORGE_PREVIEW_EXTERNAL_URL`, `FORGE_PREVIEW_TLS_CERT`, and `FORGE_PREVIEW_TLS_KEY`, then run:

```bash
docker compose -f docker-compose.yml -f docker-compose.previews.yml up -d --build
```

Use a dedicated rootless Docker daemon where possible. The certificate files must be readable by Forge and visible to the Docker daemon. Docker assigns each preview a dynamic host port, so the Docker host firewall and any network proxy must pass those published ports to the preview host. A fixed-port-only ingress cannot route these links as configured. `FORGE_PREVIEW_BIND` defaults to `0.0.0.0`; `FORGE_PREVIEW_PUBLIC_HOST` is only needed when the hostname differs from the external URL.

## Architecture

```
apps/web        Next.js UI + custom Node server: /git CGI bridge, SSH
                transport, SSE, in-process worker — one process story
apps/worker     standalone worker entry (production split)
packages/git    bare-repo lifecycle, typed plumbing, diff parser, blame,
                grep, archive extraction, hardened hook scripts
packages/db     Drizzle schema (29 tables) + auth (scrypt, PATs, TOTP,
                Redis limiter) + migrations runner with safe adoption
packages/jobs   post-receive pipeline (sync, auto-PR, CODEOWNERS),
                review/index/preview workers, webhook delivery
packages/ai     review engine (Claude | deterministic), embeddings
                (pluggable provider), Q&A, plans, issue triage
packages/sandbox docker/process preview runners + lifecycle prescan
packages/shared domain types end-to-end
```

Deep dive: [ARCHITECTURE.md](./ARCHITECTURE.md) · Security audit history: three adversarial review rounds, 33 findings (4 critical), all fixed and regression-pinned.

## Verified behavior

`pnpm test` runs the end-to-end and unit suites. The integration flows boot real servers and drive real `git`:

- clone → push → **auto-PR with self-drafted title** → AI review posts findings → preview build → squash merge
- sandboxed PR builds support npm (with or without a lockfile) and pnpm (frozen lockfile, runner-pinned pnpm 9.15.4). Docker-backed live previews require a root start script. Preview links are token-gated, expire, isolate app cookies per preview, and block app network egress. Yarn/Bun lockfiles, private or Git package sources, and repository Dockerfile builds are blocked with next steps in the PR build log.
- **empty-repo first push** → PR against a not-yet-existing base → merge creates `main`
- CODEOWNERS assignment from the PR head; reviewer inbox queue; non-member requests rejected
- branch protection: direct pushes, force-pushes, deletions all refused; merge requires non-author approval
- TOTP 2FA full cycle: enroll → challenged login → wrong-code rejection → single-use recovery → disable
- `Fixes #n` auto-close; duplicate-issue similarity; triage labeling
- webhook HMAC + delivery log + redelivery; releases create real tags
- brute-force lockout (in-memory and Redis-shared); audit log scoping

Load profile (measured, production build): **300 rps @ 100 concurrent connections**, zero failures, 3.3ms mean.

## Project layout conventions

- Server components read the DB directly via `server/api.ts`; client islands stay small and fetch JSON routes.
- One authz module (`server/authz.ts`) gates pages, routes, transports, and SSE — never inline policy.
- All git access goes through typed `@forge/git` wrappers (argv-safe, timeout-capped).
- Migrations are the only schema source of truth; the runner adopts push-era databases *only* when per-object verification passes.

## License

MIT.
