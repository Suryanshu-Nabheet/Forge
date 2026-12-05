# Engineering backlog

Tasks below are ordered by user impact and risk. Keep each change focused, add a test with each behavior change, and record discoveries as concrete follow-up work.

## UI/UX & Keyboard-First Polish (`apps/web`)

- [ ] Make command-palette arrow navigation wrap and support Home/End, with browser coverage.
- [ ] Add a clear loading state for repository routes and a recoverable route error boundary.
- [ ] Announce branch-deletion failures accessibly and preserve enough context to retry safely.
- [ ] Make keyboard shortcuts discoverable from the command palette and help UI.

## Core Git, PRs & Issue Workflows (`packages/git`, `packages/jobs`, `packages/db`)

- [ ] Make branch deletion compare-and-swap against the branch tip shown to the user.
- [ ] Reconcile branch and commit metadata safely when push callbacks arrive late or out of order.
- [ ] Make concurrent PR merge attempts return a stable, actionable result.
- [ ] Keep Git refs and branch rows recoverable if database cleanup fails after a successful ref update.
- [ ] Add replay tests proving duplicate post-receive callbacks converge without duplicate PRs or stale branch rows.

## AI Review, Semantic Search & Previews (`packages/ai`, `packages/sandbox`)

- [ ] Show actionable retry guidance when semantic indexing fails or is stale.
- [ ] Verify provider changes cannot mix incompatible embedding dimensions or model versions.
- [ ] Expose each branch index's indexed commit, provider, last error, and retry state to repository readers.

## Reliability, Performance & Test Coverage

- [x] Keep architecture and operations docs aligned with migrations, checks, and actual runtime behavior.
- [ ] Run and document the paired database and Git-storage backup/restore recovery path in CI.
- [ ] Test upgrades from the previous released schema against both clean and already-populated databases.
- [ ] Make the standard CI gate report recovery tests separately so backup regressions are easy to diagnose.

## Completed foundation (historical)

- [x] Monorepo foundation, typed Git plumbing, native HTTP/SSH Git transport, repository hooks, and database-backed ref synchronization.
- [x] Repository explorer, command palette, pull requests, issues, settings, semantic search, and code Q&A.
- [x] AI review, embeddings, issue planning, intent scaffolding, and isolated PR build/preview workflows.
- [x] Branch comparisons, commit history, stars, watches, forks, webhooks, audit events, and two-factor authentication.
- [x] Unit/integration suites, browser workflows, backup/recovery coverage, contributor documentation, and quality gates.
