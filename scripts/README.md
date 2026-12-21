# Repository scripts

All scripts run from the repository root and are bash 3.2 compatible.

| Script | Purpose |
| --- | --- |
| `setup.sh` (`pnpm bootstrap`) | Bootstrap a local checkout: install dependencies, create `.env`, create the PostgreSQL database, run migrations, seed demo data, and optionally install Chromium (`--with-browser`) |
| `doctor.sh` (`pnpm check:env`) | Check Node.js/pnpm/git, `.env`, PostgreSQL connectivity, schema/migrations, storage, and optional Redis/Docker/Chromium configuration |
| `dev.sh` (`pnpm dev`) | Boot the single-process development server (Next UI + Git HTTP/SSH + in-process worker) with `.env` loaded |
| `check.sh` (`pnpm check`) | Run lint, typecheck, production build, production dependency audit, application tests, and recovery tests |
| `backup.sh` (`pnpm backup`) | Write a consistent paired PostgreSQL + `FORGE_STORAGE_ROOT` backup with a completion marker |
| `reset-demo.sh` (`pnpm demo:reset`) | Drop and recreate the local demo database from migrations, then reseed |
| `with-env.sh` | Load `.env` without overriding already-exported variables, then `exec` a command; used by package scripts |

Shared helpers live in `lib/`:

- `lib/common.sh` — root path resolution, logging, prerequisite checks, and storage-root resolution.
- `lib/env.sh` — dotenv loading (quotes, inline comments, `$USER` expansion) and safe `.env` value updates.
- `lib/postgres.sh` — PostgreSQL URL parsing/validation, database existence checks, and credential redaction for diagnostics.

Environment precedence: variables already exported in your shell win over values in `.env`. Copy `.env.example` to `.env` and adjust as needed; `pnpm bootstrap` does this automatically and fills in your local PostgreSQL user.

`pnpm bootstrap` and `pnpm check:env` are custom package scripts; pnpm itself also ships built-in `setup`/`doctor` commands, so use the documented script names (or `./scripts/setup.sh` and `./scripts/doctor.sh` directly).
