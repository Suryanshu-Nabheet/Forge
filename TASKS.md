# TASKS — Forge implementation checklist

> Protocol: work top-to-bottom. Tick `[x]` as each item completes. No placeholders in critical paths.

## Phase 2 — Foundation & Git transport engine
- [x] 2.1 Monorepo scaffold: `pnpm-workspace.yaml`, `turbo.json`, root `package.json`, `tsconfig.base.json`, `.gitignore`, `.env.example`
- [x] 2.2 `packages/shared` — domain types (DiffFile, ReviewAnalysis, Intent, JobPayloads, etc.)
- [x] 2.3 `packages/git` — storage root resolution, bare repo `init`, post-receive hook installer
- [x] 2.4 `packages/git` — plumbing wrappers (rev-parse, ls-tree, cat-file, rev-list, diff-tree) with typed results
- [x] 2.5 `packages/git` — diff builder: commit-to-commit unified diff → structured hunks with line anchors
- [x] 2.5b `packages/git` — `git archive` extraction helper (sandbox snapshots)
- [x] 2.6 Drizzle schema (all tables from ARCHITECTURE §4) + `db:push` + cosine-distance SQL function
- [x] 2.7 Better-Auth setup (email/password) + Drizzle adapter + session cookie for custom server
- [x] 2.8 PAT issuance/verification (sha256 at rest) + Basic/Bearer auth resolvers for git transport
- [x] 2.9 SSH key model (title/fingerprint/publicKey) + settings UI
- [x] 2.10 Custom Node server: forward to Next, serve `/git/*` via `git http-backend` CGI bridge, route `/internal/hooks/post-receive`
- [x] 2.11 post-receive → DB ref/commit sync + intent-pattern PR auto-open
- [x] 2.12 Verify end-to-end: `git clone` (anon + PAT), `git push` (PAT), branches/commits in DB

## Phase 3 — Core collaboration UI
- [x] 3.1 App shell: dark theme (Tailwind + shadcn-style tokens), top nav, ⌘K palette, toasts
- [x] 3.2 Dashboard `/` — repo list, activity feed
- [x] 3.3 Repo explorer: file tree, code viewer, branch switcher, commit history
- [x] 3.4 New repo page (`/new`) — creates org/repo + bare git dir + DB row + default branch
- [x] 3.5 Pull requests list + PR view: Monaco-style diff viewer, inline comments, merge box (merge/rebase/squash)
- [x] 3.6 Issues/intents list + detail: keyboard nav, statuses, labels, spec sections
- [x] 3.7 Settings: SSH keys + PATs UI
- [x] 3.8 Global search page + repo Ask page (semantic, citations)

## Phase 4 — AI-native layer
- [x] 4.1 `packages/ai` client: feature-detect `ANTHROPIC_API_KEY` → Claude mode | heuristic mode
- [x] 4.2 Review engine: diff → findings (security/logic/tests/risk) both modes, same output shape
- [x] 4.3 PR review job: triggered on PR open/update, posts inline `review_comments`, risk score on PR
- [x] 4.4 Embeddings: chunking (tree-sitter where available, else text chunks), local hash embedder (API mode wired)
- [x] 4.5 Semantic index job on push → `embeddings` rows; Ask endpoint → top-k chunks → cited answer
- [x] 4.6 Intent plan job: "Draft Implementation Plan" → structured plan into `intents.aiState.plan`
- [x] 4.7 Spec-to-PR: create branch `i{n}-{slug}` with INTENT.md scaffold, link intent ↔ PR via `intent_links`

## Phase 5 — Ephemeral sandbox runner
- [x] 5.1 `packages/sandbox` interface + feature detection (docker | process)
- [x] 5.2 Process adapter: git archive snapshot, sanitized env, timeout/output cap/concurrency semaphore, process-group kill
- [x] 5.3 Lifecycle-script prescan (block `curl|sh` install scripts)
- [x] 5.4 Preview job: on PR push → build → stream logs to `job_events` → SSE → PR page card + re-run
- [x] 5.5 Docker adapter (same interface, used when Docker up)

## Phase 6 — Verification & polish
- [x] 6.1 Seed script: demo org, users, PATs, repos, issues, PRs (incl. one vulnerable diff for AI review demo)
- [x] 6.2 Integration tests: git clone/push E2E, PAT auth, diff correctness, queue run, heuristic review determinism, sandbox build, Q&A citations, merge strategies
- [x] 6.3 `pnpm typecheck` green
- [x] 6.4 `pnpm test` green
- [x] 6.5 `pnpm build` green
- [x] 6.6 README.md with exact run commands

## Phase 7 — Collaboration surface completion
- [x] 7.1 Commit history page (`/[org]/[repo]/commits`) — per-branch, tags shown, links to detail pages
- [x] 7.2 Commit detail page (`/commits/[sha]`) — message body, stats, per-commit diff, parent links
- [x] 7.3 Compare page (`/compare`) — branch × branch commit list + diff + "open pull request"
- [x] 7.4 SSH transport (`ssh-server.ts`) — git-over-SSH on FORGE_SSH_PORT, public-key auth against stored keys, protocol v2, same hook chain as HTTP
- [x] 7.5 Storage-root resolution hardening (monorepo-relative paths work from any cwd)
- [x] 7.6 Stars + watchers (tables, toggle APIs, header buttons with counts, 401s for anonymous)
- [x] 7.7 Forks (git mirror clone into forker's personal org, lineage table, collision suffixing, lineage shown on both sides)
- [x] 7.8 Webhooks (tables, CRUD API with write gate, HMAC-SHA256 signed delivery, delivery log, ping/push/pull_request/pr_merged events, hardening: timeout, no redirects, response cap, http(s) only)
- [x] 7.9 e2e-new-features suite (19 tests) — all four features covered against a real server
- [x] 7.10 `pnpm typecheck`, `pnpm test`, and `pnpm build` green

## Phase 8 — Remaining product readiness

These items are still open; the checked phases above describe implemented features, not a claim that every production use case is finished.

- [ ] 8.1 Secure live PR previews: launch each app in an isolated runtime; route to a short-lived, access-controlled URL; enforce network and resource limits; stop previews on PR close, timeout, or cleanup; test hostile apps and concurrent users.
- [ ] 8.2 Embedding index lifecycle: record provider/model/dimension per repo and branch; rebuild indexes atomically when configuration changes; detect stale or mixed vectors and show a recovery action.
- [ ] 8.3 Permission model: define read/write/admin roles, enforce them consistently across pages, APIs, Git HTTP/SSH, and SSE, and document the role matrix. Current policy gives every org member repo write access.
- [ ] 8.4 Automated browser coverage: add repeatable browser tests for sign-in/2FA, repo setup, PR review/merge, issues, search, settings, and common failure states; include keyboard and narrow-screen checks.
- [ ] 8.5 Production recovery checks: test backup restoration, interrupted migrations, worker crash/retry, queue recovery, and multi-worker deployments against a production-like setup.
- [ ] 8.6 Build compatibility: support Yarn/Bun and private registry setups with pinned versions and explicit egress rules, or provide clear actionable UI guidance when a repo cannot be built.
- [ ] 8.7 Scale search and data views: replace the fixed 2,000-row semantic-search candidate scan with indexed retrieval, and add pagination or cursor loading for growing lists.
- [ ] 8.8 AI quality checks: keep a representative review/search/triage evaluation set, measure false positives and citation quality, and show which AI mode produced each result.
- [ ] 8.9 AI usage controls: set per-user request and token budgets, timeouts, and clear limit responses for authenticated search, Q&A, planning, and external embedding calls.
