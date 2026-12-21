# Backup & restore

Forge state lives in two places that must be snapshotted together:

1. **Postgres** — users, sessions, PRs, intents, releases, queue, embeddings, audit log.
2. **`FORGE_STORAGE_ROOT`** — bare Git repositories (the actual code) and the SSH host key.

`scripts/backup.sh` writes a timestamped `db-*.sql.gz` + `repos-*.tar.gz`
pair and a `backup-*.complete` marker after both files have been written.
The repository archive includes bare Git repositories and the SSH host key
when present.
Use the matching filenames recorded in that marker; ignore pairs without
one. The script cannot pause the application itself. Stop web and worker
processes before running it so Git pushes and database writes cannot make
the two halves disagree:

```bash
docker compose stop web # also stop any separately deployed worker
DATABASE_URL=postgresql://forge:forge@localhost:5432/forge \
FORGE_STORAGE_ROOT=/data ./scripts/backup.sh
```

`pnpm backup` (or `./scripts/backup.sh`) also loads `.env` automatically when
present; exported variables like the ones above take precedence. Monorepo
relative values such as `FORGE_STORAGE_ROOT=apps/web/data` are resolved from
the repository root, while plain relative values resolve under `apps/web`,
matching the application's default working directory.

The host needs `pg_dump`, `gzip`, and `tar`. Run backups daily with the app
paused for the backup window. For large installs, prefer volume-level
snapshots of both halves taken while the app is paused.
Store backup files in protected or encrypted storage; they include the SSH
private host key and sensitive application data.

## Restore

1. Select the matching SQL and repository archives from a
   `backup-*.complete` marker.
2. Pause writes while keeping Postgres available (`docker compose stop web`;
   also stop any separately deployed worker).
3. Extract the matching repositories into `$FORGE_STORAGE_ROOT`.
4. Restore the SQL dump into an empty, existing database as its owner:

   ```bash
   tar -xzf repos-<stamp>.tar.gz -C "$FORGE_STORAGE_ROOT"
   gunzip -c db-<stamp>.sql.gz | psql --set ON_ERROR_STOP=on "$DATABASE_URL"
   ```

5. Restart the app (`docker compose up -d web`). Migrations run automatically and the boot repair pass
   reinstalls Git hooks into every repository.

If the database is newer than the repositories (restored from mismatched
halves), repo rows may reference missing bare directories; delete those rows
or restore the matching pair. If the repositories are newer, extra bare
directories are invisible to the app until rows exist — harmless.
