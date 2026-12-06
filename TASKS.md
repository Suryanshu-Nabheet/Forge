# Engineering backlog

Tasks below are ordered by user impact and risk. Keep each change focused, add a test with each behavior change, and record discoveries as concrete follow-up work.

## UI/UX & Keyboard-First Polish (`apps/web`)

- [x] Make command-palette arrow navigation wrap and support Home/End, with browser coverage.
- [x] Add repository-route loading feedback that preserves client-side navigation; cover folder, issue, and pull-request transitions in the browser suite.
- [x] Announce stale branch-deletion failures accessibly and require reconfirmation with the latest branch tip.
- [x] Make keyboard shortcuts discoverable from the command palette and help UI.
- [x] Keep repository issue counts current after client-side issue creation.
- [x] Cover successful branch deletion through the browser UI, in addition to API and stale-tip conflict coverage.
- [x] Keep repository progress feedback from interrupting branch-switcher navigation; verify the query route in the browser suite.
- [x] Keep repository issue counts correct after closing or reopening an issue from its detail page.
- [x] Announce live repository issue and pull request count changes to assistive technology.
- [x] Verify keyboard help on narrow viewports and with keyboard-only navigation.
- [x] Show confirmed pull-request reviews immediately and announce approval changes accessibly.
- [x] Show confirmed issue comments and replies immediately after posting.
- [x] Test repository progress behavior for browser back/forward and interrupted navigation.
- [ ] Keep file-finder links and listbox keyboard semantics accessible to screen readers.
- [ ] Verify repository loading announcements and progress state with reduced-motion settings.
- [ ] Reconcile optimistic issue and pull-request status after refresh errors or external updates.
- [ ] Cover focus restoration and Escape behavior when file-finder navigation succeeds or fails.

## Core Git, PRs & Issue Workflows (`packages/git`, `packages/jobs`, `packages/db`)

- [x] Make branch deletion compare-and-swap against the branch tip shown to the user.
- [x] Reconcile branch and pull request metadata safely when push callbacks arrive late or out of order.
- [x] Make concurrent PR merge attempts return a stable, actionable result.
- [x] Cover an external base-branch advance during merge and verify the retryable conflict response.
- [x] Recover branch metadata and its audit trail if database or audit writes fail after a successful Git ref deletion.
- [x] Add replay tests proving duplicate post-receive callbacks converge without duplicate PRs or stale branch rows.
- [x] Cover malformed JSON, invalid expected tips, and unusual branch names in branch-deletion API tests.
- [x] Deduplicate outbound push webhook deliveries across post-receive retries.
- [x] Recover branch metadata and queued jobs after process failure during locked post-receive work.
- [x] Rebuild branch rows from bare Git refs after the application misses a post-receive callback.
- [x] Automatically reconcile branch deletions left pending when clients do not retry after a recoverable persistence failure.

## AI Review, Semantic Search & Previews (`packages/ai`, `packages/sandbox`)

- [ ] Show actionable retry guidance when semantic indexing fails or is stale.
- [ ] Verify provider changes cannot mix incompatible embedding dimensions or model versions.
- [ ] Expose each branch index's indexed commit, provider, last error, and retry state to repository readers.

## Reliability, Performance & Test Coverage

- [x] Keep architecture and operations docs aligned with migrations, checks, and actual runtime behavior.
- [ ] Run and document the paired database and Git-storage backup/restore recovery path in CI.
- [ ] Test upgrades from the previous released schema against both clean and already-populated databases.
- [ ] Make the standard CI gate report recovery tests separately so backup regressions are easy to diagnose.
- [ ] Add an automated test for a push racing with the final compare-and-swap branch deletion.

## Completed foundation (historical)

- [x] Monorepo foundation, typed Git plumbing, native HTTP/SSH Git transport, repository hooks, and database-backed ref synchronization.
- [x] Repository explorer, command palette, pull requests, issues, settings, semantic search, and code Q&A.
- [x] AI review, embeddings, issue planning, intent scaffolding, and isolated PR build/preview workflows.
- [x] Branch comparisons, commit history, stars, watches, forks, webhooks, audit events, and two-factor authentication.
- [x] Unit/integration suites, browser workflows, backup/recovery coverage, contributor documentation, and quality gates.
