# Forge

**Self-hosted Git hosting and code collaboration for teams.**

Forge brings Git repositories, code review, issues, team workflows, and optional AI assistance into one service you can run on your own infrastructure. It supports real Git clients over HTTP and SSH.

[Features](#features) · [Quick start](#quick-start) · [Self-hosting](#self-hosting) · [Configuration](#configuration) · [Development](#development)

## Screenshots

| Dark theme | Light theme |
| --- | --- |
| <img src="docs/screenshots/forge-repository-dark.png" alt="Forge repository page in dark theme" width="100%"> | <img src="docs/screenshots/forge-repository-light.png" alt="Forge repository page in light theme" width="100%"> |

*Screenshots show the repository interface with sample browser-test data.*

## Features

- **Git hosting:** clone, fetch, and push over smart HTTP or SSH; browse files, commits, branches, tags, and blame.
- **Pull requests:** compare branches, review changes with threaded comments, request approvals, apply branch protection, and merge with conflict checks.
- **Issues and planning:** assign work, manage labels and discussion, find similar issues, and create implementation plans with optional AI support.
- **Code search and Q&A:** search indexed repositories and ask questions with file and line references. Embeddings can use a configured OpenAI-compatible provider.
- **Team collaboration:** organizations, members and roles, stars, watches, notifications, and signed webhooks.
- **Automated review:** PR updates can trigger secret and risky-code checks, test-gap hints, and a risk summary. Deterministic checks work without an AI provider; Claude support is optional.
- **Self-hosted operations:** PostgreSQL-backed metadata, persistent bare Git repositories, health probes, migrations, backups, and an optional worker process.

## Quick start

### Requirements

- Node.js 22 or newer
- pnpm 12.21.0
- PostgreSQL 17 is used by the Compose setup; custom installations need the `cube` extension available

For a local development setup, clone the repository and run the setup script:

```bash
git clone https://github.com/Suryanshu-Nabheet/Forge.git
cd Forge
pnpm bootstrap
```

`pnpm bootstrap` installs dependencies, creates `.env` from `.env.example` using your local PostgreSQL user, creates the `forge` database, applies migrations, and seeds the demo organization and repository. It is safe to rerun and skips work that is already complete. Start PostgreSQL first; the script uses the `psql` client. Pass `--with-browser` to also install Chromium for the browser tests, or `--help` to list all options.

Start the development server:

```bash
pnpm dev
```

`pnpm dev` loads `.env` automatically, and `pnpm check:env` verifies your local prerequisites, configuration, database migrations, and optional services. Open [http://localhost:3000](http://localhost:3000). The seeded repository is `acme/iris`; sign in as `ada@acme.dev` or `grace@acme.dev`. Set `FORGE_DEMO_PASSWORD` before running `pnpm bootstrap` (or `pnpm seed`) to choose a different demo password; otherwise it defaults to `password123`. Demo seeding is disabled in production.

To configure the local database manually instead, run `pnpm install`, `createdb forge`, `cp .env.example .env`, then `pnpm db:migrate && pnpm seed` (the repository scripts expand the `$USER` placeholder automatically).

To exercise Git over HTTP, clone the demo repository, create a branch named for an existing issue, and push it:

```bash
git clone http://localhost:3000/git/acme/iris.git
cd iris
git switch -c i3-my-change
# Make and commit a change
git push -u origin i3-my-change
```

The seeded issue `#3` gives the push pipeline an issue to link to the new branch and pull request.

## Self-hosting

The Compose setup runs Forge with PostgreSQL and persistent volumes for database and repository data. Set a stable encryption secret before the first start:

```bash
export FORGE_SECRET="$(openssl rand -hex 32)"
docker compose up -d --build
```

Forge listens on port `3000` for the web app and `2222` for SSH. Set `FORGE_EXTERNAL_URL` to the public HTTPS address when running behind a reverse proxy. If the proxy forwards signup traffic, configure `FORGE_TRUSTED_PROXY_CIDRS` and have the final proxy overwrite `X-Forwarded-For` with one client IP so per-client signup and login limits work correctly. The first user can register through the web app; the demo seed command is for development only.

Live pull-request previews are opt-in. They require Docker access and the Compose override in `docker-compose.previews.yml`; Docker socket access gives Forge control over that daemon. Review the preview requirements and network behavior in the comments in that file before enabling it.

Forge stores state in both PostgreSQL and `FORGE_STORAGE_ROOT`. Back up and restore both together. See [the backup guide](docs/backup.md) for the safe order of operations.

## Configuration

`DATABASE_URL` is required. PostgreSQL pool settings apply independently to each web or worker process; budget total connections across all replicas and reserve capacity for migrations and administration. In production, set `FORGE_SECRET` and keep it stable across restarts so enrolled two-factor accounts remain usable. The remaining settings are optional; the full reference is in [`.env.example`](.env.example).

| Variable | Purpose |
| --- | --- |
| `DATABASE_URL` | PostgreSQL connection string |
| `FORGE_DB_POOL_MAX` | Per-process connection limit (default 20, range 1–100) |
| `FORGE_DB_IDLE_TIMEOUT_MS` | Idle connection timeout (default 30 seconds, range 1,000–600,000 ms) |
| `FORGE_DB_CONNECTION_TIMEOUT_MS` | Connection acquisition timeout (default 10 seconds, range 100–120,000 ms) |
| `FORGE_SECRET` | Encryption key for stored two-factor secrets; required by the Compose setup |
| `FORGE_EXTERNAL_URL` | Public base URL used for clone links and redirects |
| `FORGE_STORAGE_ROOT` | Directory for bare Git repositories and the SSH host key |
| `FORGE_PORT` / `FORGE_SSH_PORT` | Web and SSH listen ports; set the SSH port to `0` to disable SSH |
| `ANTHROPIC_API_KEY` | Enables Claude-backed review, Q&A, and planning where configured |
| `FORGE_EMBEDDINGS_URL` / `FORGE_EMBEDDINGS_MODEL` | Optional OpenAI-compatible embeddings provider and model |
| `FORGE_SEMANTIC_INDEX_MAX_FILES` / `FORGE_SEMANTIC_INDEX_MAX_CHUNKS` | Per-job scan and embedding limits (25,000 files and 50,000 chunks by default) |
| `FORGE_SEMANTIC_INDEX_MAX_RUNTIME_MS` | Per-job semantic-index time limit (15 minutes by default) |
| `FORGE_JOB_CONCURRENCY` | Per-process in-flight job cap (default 8, range 1–100) |
| `FORGE_SEMANTIC_INDEX_CONCURRENCY` | Global indexing-job cap across workers (default 2, range 1–100) |
| `FORGE_AI_PROVIDER_CONCURRENCY` | Per-process cap for concurrent AI provider calls (default 4, range 1–100) |
| `REDIS_URL` | Shares login/signup limits and SSE fanout across replicas; SSE rejects Redis Cluster and requires `INFO cluster` permission |
| `FORGE_DEPLOYMENT_ID` | Stable Redis namespace shared by replicas in one installation; use a unique value when installations share Redis (default `default`) |
| `FORGE_METRICS_TOKEN` | Optional token for non-loopback Prometheus scraping at `/metrics`; loopback requests are allowed without a token |
| `FORGE_WORKER_METRICS_PORT` / `FORGE_WORKER_METRICS_HOST` | Optional standalone-worker `/metrics` listener; unset or `0` disables it, and the host defaults to loopback |
| `FORGE_LOGIN_IP_RATE_LIMIT` | Login request cap per verified client IP per minute (default `300`) |
| `FORGE_WEBHOOK_EGRESS` | Controls outbound webhook destinations |

## Development

Useful commands from the repository root:

| Command | Description |
| --- | --- |
| `pnpm bootstrap` | Bootstrap the checkout: install dependencies, write `.env`, create/migrate/seed the database (`--with-browser` installs Chromium) |
| `pnpm check:env` | Verify Node.js, pnpm, PostgreSQL, migrations, storage, and optional services |
| `pnpm dev` | Start the web app, Git transports, and in-process worker |
| `pnpm check` | Run the project quality gate |
| `pnpm lint` | Lint web application source, scripts, and tests |
| `pnpm typecheck` | Type-check workspace packages |
| `pnpm build` | Build the workspace |
| `pnpm test` | Run unit and integration tests |
| `pnpm test:recovery` | Check backup, migration, and worker recovery flows |
| `pnpm test:browser` | Run production-built Chromium workflows |
| `pnpm db:generate` | Generate a migration from schema changes |
| `pnpm db:migrate` | Apply pending migrations |
| `pnpm seed` | Create or repair local demo data |
| `pnpm demo:reset` | Drop and rebuild the local demo database, then reseed it |
| `pnpm worker` | Run the worker as a separate process |
| `pnpm backup` | Create paired database and repository backups |

The root scripts live in `scripts/` and load `.env` automatically when present; exported environment variables take precedence.

The test suites create and drop isolated databases named `forge_*`. Use a
disposable PostgreSQL instance and set `FORGE_TEST_DATABASE_URL` to an admin
connection that can create and drop databases. This is required by `pnpm test`,
`pnpm check`, and the browser suite:

```bash
FORGE_TEST_DATABASE_URL=postgresql://user:password@localhost:5432/postgres pnpm test:browser
```

The runner uses `/usr/bin/chromium` when available. Otherwise, install Playwright Chromium with `pnpm test:browser:install`.

## Architecture

| Path | Role |
| --- | --- |
| `apps/web` | Next.js interface, custom Node server, Git HTTP bridge, SSH transport, and in-process worker |
| `apps/worker` | Standalone worker entry point |
| `packages/git` | Bare-repository lifecycle and Git operations |
| `packages/db` | Drizzle schema, authentication helpers, and migrations |
| `packages/jobs` | Push pipeline, code review, indexing, previews, and webhook delivery |
| `packages/ai` | Review, embeddings, repository Q&A, plans, and issue triage |
| `packages/sandbox` | Isolated build and preview runners |
| `packages/shared` | Shared domain types |

More detail: [architecture](ARCHITECTURE.md) · [contributing](CONTRIBUTING.md) · [security policy](docs/SECURITY.md) · [backup and restore](docs/backup.md)

## License

Released under the [MIT License](LICENSE).
