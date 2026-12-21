# Forge — Architecture

> An AI-native alternative to GitHub: intent-first version control, autonomous PR review, isolated PR build checks, semantic code search, and keyboard-first issue tracking.

## 1. Guiding principles

1. **Works out-of-the-box.** Jobs run on a Postgres-backed queue (`FOR UPDATE SKIP LOCKED`, 500ms polling, stale-`active` reaper). If Docker is absent, repository build code is not executed and the build is reported unavailable. If no `ANTHROPIC_API_KEY` is set, the AI layer runs a deterministic heuristic engine behind the same interface. Zero-dependency local dev is a hard requirement, not a nice-to-have.
2. **Real Git.** The server speaks the native Git **smart HTTP protocol** by shelling out to `git http-backend` as a CGI-style process, plus `git` CLI plumbing for trees, blobs, and diffs. You can `git clone http://localhost:3000/git/demo/hello.git` with the stock Git client and it just works.
3. **One process, many jobs.** A single Node process hosts the Next.js web app, the Git HTTP transport, the background workers, and the ephemeral sandbox runner. Redis/Docker/pgvector are **optional accelerators**, each behind a feature-detecting adapter.
4. **Types end-to-end.** Typed Next.js route handlers + server components for web→server calls, Drizzle for SQL, shared domain types in `packages/shared`.

## 2. Monorepo layout (Turborepo + pnpm workspaces)

```
forge/                          # repo root, pnpm workspace + turborepo
├── ARCHITECTURE.md
├── README.md
├── turbo.json
├── package.json
├── pnpm-workspace.yaml
├── tsconfig.base.json          # shared TS compiler options
├── .env.example                # environment template (documented defaults)
├── .gitignore
├── .github/workflows/ci.yml    # quality and browser-suite CI
├── scripts/                    # setup, doctor, dev, check, and backup scripts
│   ├── setup.sh                # bootstrap local .env, DB, migrations, and seed
│   ├── doctor.sh               # prerequisite/config/database diagnostics
│   ├── with-env.sh             # run a command with .env loaded
│   └── lib/                    # shared shell helpers
├── apps/
│   ├── web/                    # Next.js (App Router) UI + custom server
│   │   ├── src/app/            # routes (dashboard, repos, PRs, issues, search, settings, API)
│   │   ├── src/server/         # server-only modules
│   │   │   ├── authz.ts        # authorization (org membership, visibility gates)
│   │   │   ├── api.ts          # server data access for pages
│   │   │   ├── git-transport.ts# git http-backend CGI bridge + auth
│   │   │   ├── ssh-server.ts   # git-over-SSH transport (ssh2, key auth)
│   │   │   └── server.ts       # custom Node http server (Next + /git)
│   │   ├── src/components/      # UI: file tree, diff viewer, palette, etc.
│   │   ├── scripts/seed.ts     # demo data seeding (`pnpm seed`)
│   │   ├── drizzle/            # generated SQL migrations
│   │   ├── drizzle.config.ts
│   │   ├── next.config.mjs
│   │   └── tests/              # Vitest integration tests and Playwright flows
│   │       ├── e2e-git-flow.test.ts # real Git clone/push against the booted server
│   │       └── browser/        # production-built Chromium workflows
│   └── worker/                 # standalone background worker entry
│       └── src/
│           ├── index.ts        # polls job queue, runs review/QA/plan/preview jobs
│           └── metrics-server.ts
├── packages/
│   ├── shared/                # domain types shared client+server
│   │   └── src/index.ts       # Intent, ReviewComment, DiffFile, job payloads…
│   ├── db/                    # Drizzle schema, migrations, auth, and rate limits
│   │   └── src/
│   │       ├── schema.ts      # tables and relations
│   │       ├── db.ts          # Drizzle client (pg driver)
│   │       ├── env.ts         # boot-time environment validation
│   │       ├── migrate.ts     # migration runner
│   │       └── auth.ts        # sessions, PATs, and password helpers
│   ├── jobs/                  # queue worker, push pipeline, previews, webhooks
│   │   └── src/
│   │       ├── worker.ts      # job claim loop and retry handling
│   │       ├── post-receive.ts# push event processing
│   │       └── webhooks.ts    # signed outbound webhook delivery
│   ├── ai/                    # AI layer
│   │   └── src/
│   │       ├── client.ts      # feature-detect ANTHROPIC_API_KEY → real | fallback
│   │       ├── review.ts      # PR review analysis
│   │       ├── qa.ts          # semantic codebase Q&A
│   │       ├── plan.ts        # Intent → implementation plan
│   │       └── embeddings.ts   # chunking + embedding (API or local hash-based)
│   ├── git/                   # Git engine
│   │   └── src/
│   │       ├── engine.ts      # bare repo lifecycle, storage root resolution
│   │       ├── plumbing.ts    # typed wrappers: cat-file, ls-tree, rev-list…
│   │       ├── diff.ts        # unified diff → structured hunks
│   │       └── archive.ts     # git archive extraction for sandboxes
│   └── sandbox/               # ephemeral preview runner
│       └── src/
│           ├── index.ts       # adapter selection (docker | process)
│           ├── docker.ts      # docker CLI adapter
│           ├── process.ts     # child_process adapter with limits
│           └── scanner.ts    # package.json lifecycle-script prescan
```

## 3. Why a custom Node server (not pure Next)

Next.js App Router cannot cleanly proxy the Git smart HTTP protocol: `git receive-pack` needs raw bidirectional body streaming and chunked status-line responses. So a thin custom server (`apps/web/src/server/server.ts`) forwards all normal traffic to Next.js and directly serves `/git/*` by bridging to `git http-backend` as a CGI child process. One `pnpm dev` boots web + git + workers.

### 3.1 Git smart HTTP handling

```
client (git CLI)                     apps/web custom server
    │  GET  /git/{owner}/{repo}.git/info/refs?service=git-upload-pack
    │ ─────────────────────────────▶ CGI env → spawn git http-backend
    │  ◀── application/x-git-upload-pack-advertisement
    │  POST /git/{owner}/{repo}.git/git-upload-pack   (fetch: negotiation + pack)
    │ ─────────────────────────────▶ CGI bridge, streamed
    │  POST /git/{owner}/{repo}.git/git-receive-pack  (push)
    │ ─────────────────────────────▶ CGI bridge (PAT with repo:write required)
    │                                 post-receive hook → internal HTTP callback
    │                                 → update DB refs, enqueue index + AI jobs
```

### 3.1b Git over SSH (`FORGE_SSH_PORT`, default 2222; 0 disables)

`FORGE_SSH_PORT` accepts `0` to disable SSH or an integer TCP port from `1` to
`65535`; invalid values fail startup before either listener opens.
A second listener (`ssh-server.ts`, `ssh2` server) speaks the standard git-over-SSH
convention: the client sends `git-upload-pack '/org/repo.git'` (or `git-receive-pack`)
as an exec request. Auth is public-key only: the presented key blob must byte-match a
stored `ssh_keys` row (identity → user), and the SSH signature is verified against the
session blob. ACL mirrors HTTP: fetch = public-or-any-org-role, push = write/admin. The request is
piped to the real `git-upload-pack`/`git-receive-pack` with the bare repo as cwd, so the
same `pre-receive`/`post-receive` hook chain fires (branch protection, DB sync, auto-PR,
webhooks). Git protocol v2 is negotiated via the `SendEnv=GIT_PROTOCOL` session env.
The SSH host key (ed25519) is generated with `ssh-keygen` on first boot into
`$FORGE_STORAGE_ROOT/ssh_host_ed25519_key` (override with `FORGE_SSH_HOST_KEY`).
On `SIGTERM` or `SIGINT`, Forge stops accepting SSH connections, sends `SIGTERM`
to active Git transport processes, escalates survivors to `SIGKILL` after four
seconds, and closes their sessions. SSH teardown is bounded to five seconds so
it cannot keep application shutdown open indefinitely.

### 3.2 Node CGI bridging notes

`git-http-backend` reads HTTP request metadata from **environment variables** (`REQUEST_METHOD`, `PATH_INFO`, `QUERY_STRING`, `CONTENT_TYPE`, `CONTENT_LENGTH`, `GIT_PROJECT_ROOT`, `GIT_HTTP_EXPORT_ALL`) and the request body from stdin; it writes a CGI response (headers, then body) to stdout. Our bridge:
- streams the request body into the child's stdin,
- parses the CGI response from stdout: headers/body split on `\r\n`,
- relays the `Status:` header as the HTTP status, all other headers, and streams the body to the client (chunked; stock git handles this),
- after a successful receive-pack, the post-receive hook (installed into every bare repo at creation) POSTs the ref updates to the server's internal endpoint.

The post-receive handler then:
1. upserts branches/commits in Postgres,
2. auto-opens/updates PRs matching intent branch patterns (`i{number}-…`),
3. enqueues the semantic-index job, the AI PR review job, and the ephemeral preview job.

Branch update and deletion callbacks are serialized with a PostgreSQL advisory lock scoped to the repository and branch. While holding that lock, the handler reads the live bare-repository ref and reconciles to its current tip, so a delayed callback cannot roll branch or PR metadata back to an older commit.

At startup, Forge compares each repository's live branch refs with its database rows and sends only mismatches through the same locked reconciliation path. This repairs refs whose post-receive callback was missed and removes rows for deleted refs; aligned branches are left untouched.

A Git ref update is already accepted before its post-receive callback runs. If SIGTERM starts while that callback is waiting on a database lock, bounded HTTP draining may return a sanitized error or close the hook connection; it cannot roll the ref back. Replaying the callback is safe, and a restarted server repairs missed callbacks from the live refs during startup reconciliation. The pool-health integration case covers the bounded shutdown outcome, and the Git-flow recovery case covers repair after restart.

API-driven branch deletion writes a durable `branch_delete_reconcile` job before removing the Git ref. If the request cannot commit branch metadata, activity, and audit together, the worker retries that transaction under the same branch lock. A recovery ID makes request retries and worker retries idempotent; if the ref still exists, the job safely completes without recording a deletion.

Advisory lock acquisition uses nonblocking attempts and returns pooled connections between waits. Awaited database work inside a held lock uses that same connection, preventing queued lock requests from starving the work that must release the lock; external webhook delivery remains fire-and-forget.

The PostgreSQL pool is process-local and defaults to 20 connections, a 30-second idle timeout, and a 10-second connection timeout. Configure `FORGE_DB_POOL_MAX` (1–100), `FORGE_DB_IDLE_TIMEOUT_MS` (1,000–600,000), and `FORGE_DB_CONNECTION_TIMEOUT_MS` (100–120,000) for each web or worker process. The pool is stored on the Node process global so the custom server, in-process workers, and separately bundled Next route handlers share one pool and one configured connection budget. A separately deployed worker has its own process pool. Budget each process's configured pool maximum, and the maxima across all replicas, against PostgreSQL's connection limit. The production route test exercises a built registration handler while the custom server's only pool connection is held and confirms the route waits for that connection.

## 4. Database schema (PostgreSQL + Drizzle ORM)

| table | purpose | key columns |
|---|---|---|
| `users` | identity | id, email, name, handle, password_hash, avatar_url, totp_secret, totp_enabled_at, recovery_codes |
| `sessions` | web sessions | token, user_id, expires_at |
| `ssh_keys` | user SSH keys | user_id, title, fingerprint, public_key |
| `personal_access_tokens` | git/API tokens | user_id, name, token_hash (sha256), prefix, scopes, expires_at, revoked_at |
| `organizations` | owners of repos | id, slug, name, description, owner_id |
| `org_members` | org membership | org_id, user_id, role |
| `repositories` | repo registry | org_id, name, description, visibility, default_branch, protected_branches |
| `branches` | ref cache | repo_id, name, commit_sha, is_default |
| `commits` | commit cache | repo_id, sha, message, author_name, author_email, authored_at, parent_shas |
| `pull_requests` | PRs | repo_id, number, title, base_branch, head_branch, head_sha, status, author_id, risk_score, merged_commit_sha, intent_id, review_mode |
| `pr_approvals` | PR approvals | pr_id, user_id, state |
| `pr_review_requests` | requested reviewers | pr_id, user_id, source |
| `review_comments` | PR comments | pr_id, commit_sha, path, line, side, body, kind (ai_review/human/ai_plan), author_id, resolved_at |
| `intents` | issues/specs/intents | repo_id, number, title, description, status, kind, labels, author_id, branch_name, linked_pr_id, plan, plan_state, priority, triage_mode |
| `intent_assignees` | issue assignees | intent_id, user_id |
| `intent_links` | spec↔code lineage | intent_id, kind, value |
| `releases` | tagged releases | repo_id, tag_name, target_sha, name, notes, is_draft, is_prerelease |
| `embeddings` | semantic index | repo_id, branch, path, line_start, line_end, symbol, content, embedding real[], search_embedding (generated cube projection) |
| `embedding_indexes` | per-branch index profile | repo_id, branch, commit_sha, provider_key, model, dimension, status, error, job_id |
| `embedding_index_staging` | job-scoped vectors staged in bounded batches before an atomic branch-index swap | job_id, repo_id, branch, path, line range, content, embedding real[] |
| `job_queue` | Postgres queue | queue, payload, status, run_at, attempts, locked_by |
| `job_runs` | observability of jobs | job_queue_id, type, repo_id, pr_id, status, payload, result, error |
| `job_events` | streamed job logs | job_run_id, level, message |
| `previews` | ephemeral build checks and environments | repo_id, pr_id, branch, commit_sha, status, adapter, build_log, url, expires_at |
| `activities` | activity feed | repo_id, user_id, type, data |
| `stars` | repo stars | repo_id, user_id (unique pair) |
| `watchers` | repo watchers | repo_id, user_id (unique pair) |
| `forked_repos` | fork lineage | repo_id (unique), forked_from_repo_id |
| `webhooks` | per-repo hooks | repo_id, url, secret, events jsonb, active |
| `webhook_deliveries` | delivery log | webhook_id, event, status, response_status, duration_ms, payload, dedupe_key |
| `audit_log` | append-only security audit | actor_id, actor_handle, action, target_type, target_id, ip, data |
| `ai_usage_daily` | per-user AI budgets | user_id, usage_date, request_count, estimated_tokens |
| `sse_redis_epochs` | durable SSE lease epoch per deployment | deployment_id, epoch |

### 4.1 Indexed vector retrieval

The AI layer stores provider embeddings in `real[]` columns. Migration `0010` enables PostgreSQL's `cube` extension, creates a stable 100-dimension projection, and adds a GiST index over a generated projection column. Search uses the index to select candidates, then scores the original vectors for final ordering. This avoids requiring pgvector while keeping provider dimensions intact in storage.

## 5. AI layer (`packages/ai`)

Autonomous features beyond review:
- **Issue triage**: deterministic keyword rules label new issues (security > bug > performance > feature > docs > ui > git > ai > infrastructure, capped at 3, priority-ordered) when no labels are supplied.
- **Duplicate detection**: new issues are embedded and compared against the repo's open intents; hits ≥0.42 cosine are appended to the description as `_Possible duplicates_` links.
- **PR title drafting**: auto-opened PRs title themselves from the branch slug (`i12-fix-login-timeout` → "Fix login timeout (i12)").

`client.ts` feature-detects `ANTHROPIC_API_KEY`:

- **Claude mode** (SDK wired, activates when a key is present): full-diff analysis via the Claude SDK with structured JSON output (findings, riskScore, summary, suggested patches), and RAG-style Q&A with citations.
- **Heuristic mode** (default fallback, fully deterministic): static-analysis rules — secret scanning (AWS/GitHub/Slack/generic key assignments), dangerous API patterns (`eval`, `exec` with concat, SQL string building, unawaited promises, prototype-pollution sinks), missing-test coverage delta, and a weighted risk score. Deterministic output makes integration tests stable.
- Both modes emit the same `ReviewAnalysis` shape → persisted as `review_comments` (kind=ai_review) + `pull_requests.riskScore/riskSummary`.
- AI review and Q&A provider entry points accept an optional `AbortSignal`. Review and Q&A rethrow an aborted provider request instead of starting heuristic fallback work. The synchronous Ask API forwards its incoming request signal through query embedding and Claude generation, so a disconnected browser releases the provider request; queued PR review jobs remain independent of the HTTP request that enqueued them.

### 5.1 Semantic indexing & Q&A

**Indexing** (queued on every push): code files are chunked into ~40-line windows aligned to top-level declarations (symbol names extracted); markdown by heading/paragraph. By default, chunks use a deterministic local hashing embedder (token n-grams → 256-dim, identifier-split camelCase/snake_case, L2-normalized). When `FORGE_EMBEDDINGS_URL` is configured, indexing and query embedding use the configured OpenAI-compatible endpoint and model; set `FORGE_EMBEDDINGS_DIM` to the provider's output dimension when it is known. API responses are streamed with an 8 MiB body cap; chunks are limited to 64 KiB and vectors to 4,096 dimensions before staging. API failures stop indexing or return a temporary query error rather than mixing incompatible local and provider vectors. Persist with path + line range so answers cite exact locations.

Each rebuild stores its owning queue job on the branch index profile. Workers cap chunks at 64 KiB and vectors at 4,096 dimensions, embed at most 32 chunks per provider call, and stage no more than 64 chunks or 4 MiB of chunk/vector data at a time. They stream repository paths from Git, write staged batches outside the final transaction, and atomically replace the branch vectors only after the job still owns the profile and the branch tip is unchanged. Failed and superseded attempts remove their own staged rows; retries clear rows left by killed attempts, and a periodic janitor removes rows for terminal or missing jobs while preserving queued and active work. A dedicated job-ID index keeps this cleanup efficient. Workers publish at most 32 aggregate indexing progress events per build, with chunk and file counts only; source text and vectors never enter those messages. This prevents older workers from replacing a newer index without retaining every repository vector in worker memory.

Each index job also has configurable scan, chunk, and elapsed-time budgets: `FORGE_SEMANTIC_INDEX_MAX_FILES` defaults to 25,000 Git tree files, `FORGE_SEMANTIC_INDEX_MAX_CHUNKS` to 50,000 chunks, and `FORGE_SEMANTIC_INDEX_MAX_RUNTIME_MS` to 900,000 ms. A budget failure is recorded as terminal for that attempt, removes its staging rows, and leaves the previously promoted vector rows untouched. Each worker process caps active queue jobs with `FORGE_JOB_CONCURRENCY` (default 8, range 1–100). Worker claims take a short advisory transaction lock so `FORGE_SEMANTIC_INDEX_CONCURRENCY` (default 2, range 1–100) is enforced across replicas; when those slots are occupied, queued non-index jobs can still be claimed. A FIFO gate independently caps provider-bound embedding, review, Q&A, and plan requests per process through `FORGE_AI_PROVIDER_CONCURRENCY` (default 4, range 1–100), so unrelated jobs cannot consume more provider slots than configured. These provider slots are process-local; size the value against provider quotas across all replicas.

**Q&A** (`/search`, repo Ask box): query → same embedder → cosine over repo chunks → top-k → answer. Heuristic mode builds an extractive answer with citations ("Auth is handled in `src/auth.ts:12-48` …"); Claude mode does a RAG pass over the retrieved chunks. The repository Ask page can select a live branch and keeps index status, rebuild requests, and answers scoped to that branch. It shows the indexed commit, provider kind, model, vector dimension, safe failure guidance, and whether the current user can retry a rebuild. Before Q&A ranking, the API validates persisted chunk metadata and vector values, including finite, normalized vectors of the indexed dimension. Malformed rows return a stale-index response with rebuild guidance instead of reaching ranking or the AI provider. Branch loading has retry and empty-repository states; Q&A stays disabled until a branch is available. If an indexed branch no longer has a Git ref, Ask refreshes the refs and selects the default or first live branch. A failed refresh keeps the stale selection visible, disables branch and question controls, and offers a retry.

### 5.2 Spec-to-PR workflow

Intent page → "Draft Implementation Plan" → queued AI plan job → structured plan (overview, files to create/modify, steps, acceptance criteria, risks) saved to `intents.aiState.plan`. "Create scaffold" creates branch `i{n}-{slug}` with `INTENT.md` committed via the Git engine, linking intent ↔ branch ↔ later PR through `intent_links`.

## 6. Background queue (`job_queue` via `packages/jobs` worker)

Postgres-backed queue: `job_queue` table, atomic claim via a single `UPDATE … WHERE id IN (SELECT … FOR UPDATE SKIP LOCKED)` statement, 500ms polling, exponential-backoff retries, bounded in-flight concurrency (8), and a reaper that requeues jobs left `active` by a dead worker (>10 min).

Known job queues: `semantic_index`, `pr_review`, `qa_answer`, `intent_plan`, `preview_build`, and `branch_delete_reconcile`. Before dispatch, the worker validates each claimed database row's lease-critical fields and each persisted queue name and payload. Invalid attempt counters are terminalized in bounded batches sized to the current claim budget before claim increments can overflow. The same transaction proceeds to claim eligible jobs, so a backlog of malformed rows does not require a cleanup-only poll before healthy work can advance. Each terminalized row receives a diagnostic `job_runs` row; malformed claim rows are failed with a diagnostic `job_runs` row, while an unusable row ID rolls back the claim transaction. Unknown queues and malformed payloads fail immediately with an error recorded on both the queue row and its `job_runs` diagnostic row; unknown names use the `unknown` run type. Transient handler failures continue through the normal retry policy. Each claimed attempt gets a `job_runs` row, and handlers emit progress to `job_events` where applicable (streamed to the UI over SSE for pull-request jobs).

SSE lease reservation and renewal use Lua scripts over the user's lease, the deployment epoch, and the recovery guard in one atomic operation. Redis Cluster is rejected for SSE fanout because those keys do not share a hash slot. The server checks `INFO cluster` when connecting and accepts only `cluster_enabled:0`; topology must be inspectable by the Redis user. Point `REDIS_URL` at a standalone Redis server for shared SSE quotas and fanout. Login/signup rate-limit scripts use single keys, but the same configured `REDIS_URL` is used for SSE when enabled.

Authenticated SSE streams use allowlisted channel shapes and a 64 KiB serialized Redis envelope limit. Session and repository access are rechecked on each 15-second heartbeat; streams close when access is revoked or an authorization check fails, bounding stale access to one heartbeat interval plus the check time. Overlapping authorization checks for the same session and channel share one in-flight database check within a process; results are not cached, and tracking is capped at 1,024 keys. This reduces concurrent duplicate reads without extending the revocation window. Organization member additions, role changes, and removals also publish the affected user ID with the sending process ID on the deployment-scoped SSE authorization Redis channel. Other replicas close that user's active streams promptly; replicas ignore their own echoed messages. Redis is only the prompt-revocation path: if a signal is unavailable or missed, each stream still rechecks session and repository access on the 15-second heartbeat and closes on a denied or failed check. Each user may hold up to five streams across all replicas when Redis is configured: atomic Redis leases expire after 60 seconds, renew every 15 seconds using Redis server time, and release immediately on disconnect. A durable Postgres epoch records each deployment's expected Redis lease generation. If Redis loses that marker, atomic reserve and renewal scripts install a deployment-scoped recovery guard; new admissions fail with HTTP 503, and active streams close when renewal observes the guard. The guard expires after one lease lifetime, allowing stale connections to drain before a replacement stream can be admitted. Startup checks the durable epoch and applies the same guard when Redis restarted without its marker; first-time initialization also detects pre-epoch lease keys. Legacy-key discovery makes at most 100 Redis `SCAN` calls (with `COUNT 100`) and aborts startup with an actionable error if that budget is exceeded, so Forge never initializes an epoch after an incomplete scan. A Redis-backed quota denial returns HTTP 429 with `Retry-After`; if Redis is configured but quota reservation is unavailable, new streams receive HTTP 503 so the shared cap cannot be bypassed. Existing shared streams close if their lease cannot be renewed. When Redis is not configured, the same five-stream cap is enforced locally per process. Redis fanout is optional; each configured process starts a dedicated subscriber as the server listens, relays validated frames from other replicas, and suppresses its own publications. While Redis is unavailable, local event publication continues and initialization retries with exponential backoff capped at 30 seconds. At shutdown, Forge stops accepting HTTP requests immediately, allows active requests to finish for up to 20 seconds, and closes remaining HTTP connections at the deadline. It drains workers before closing the Redis publisher and subscriber; an in-progress connection setup is also closed before exit. Each connected client has a 256 KiB pending-frame budget; further frames queue while the socket is backpressured, and an over-budget or non-draining client is closed. A 30-second drain deadline bounds how long a blocked response remains registered. Heartbeats use the same per-client bounds. Pull-request log clients recover missed lines from the persisted log replay endpoint after reconnecting.

Redis-backed Forge state is namespaced by `FORGE_DEPLOYMENT_ID` using the shared `forge:{encoded-id}:` prefix; the ID is trimmed and URI-component encoded before it is added to a key or channel. Every replica in one installation must use the same stable ID; installations sharing a Redis service must use distinct IDs. The prefix applies to login/signup throttles, SSE event and authorization channels, SSE connection-lease keys, and the Redis lease recovery marker. An unset or blank value maps to `default` for compatibility with existing single-installation deployments.

`GET /metrics` exposes process-local Prometheus counters for Redis SSE initialization outcomes, shared quota denials, lease-renewal failures, expired lease recovery, repository navigation fallbacks, malformed persisted jobs, and expired worker leases. Worker counters use only fixed queue names (`pr_review`, `semantic_index`, `qa_answer`, `intent_plan`, `preview_build`, `branch_delete_reconcile`, or `unknown`) and fixed validation stages; they never include payloads or job, user, or repository identifiers. Repository fallback events are accepted only from the configured same origin and carry one of two fixed reasons. Scrapes are loopback-only by default; `FORGE_METRICS_TOKEN` enables authenticated remote scrapes using the `X-Forge-Metrics-Token` header. Counters reset with the process and must be scraped from each replica for complete fleet visibility. The standalone `pnpm worker` process can expose the same worker counters when `FORGE_WORKER_METRICS_PORT` is set; its listener defaults to loopback and remote scrapes require the same token.

## 6b. Webhooks (`packages/jobs/src/webhooks.ts`)

Per-repo hooks (`webhooks` table) receive events on push (from the post-receive handler),
pull_request open (auto + manual), pr_merged (from the merge route), and ping (on hook
creation). Delivery: POST the JSON payload with `X-Forge-Event`, `X-Forge-Delivery`, and
`X-Forge-Signature: sha256=<HMAC-SHA256(secret, body)>` headers. Hardened: http(s) URLs,
redirect responses are recorded as failures and never followed, 10s timeout, 64KB response cap, and rejection of loopback,
private, link-local, reserved, and metadata addresses. Every resolved DNS address
is checked before delivery; IPv4-mapped IPv6 addresses are evaluated as their
embedded IPv4. The chosen allowed address is pinned for each request to prevent
rebinding. Every attempt is a `webhook_deliveries` row (status, responseStatus,
durationMs, error). Delivery failures
never throw into the caller — pushes and merges complete regardless. Receiver
timeouts are 10 seconds, response bodies are capped at 64 KiB, and persisted
failure diagnostics are limited to 512 characters. Failed attempts can be
redelivered as new rows after a receiver recovers; the original remains history.
Deleting a hook cascades its delivery rows. A request already accepted by a
receiver may finish after deletion, but its final status update only targets the
deleted row and cannot recreate hook or delivery state; the redelivery API can
no longer find that delivery. Deletion does not cancel a network request that
has already started.
The worker marks pending delivery rows older than 60 seconds as failed on
startup and during its janitor pass. Webhook DNS and HTTP attempts are bounded
to 10 seconds each, so this recovery window avoids racing a live attempt while
making rows abandoned by a process restart available for explicit redelivery.
At web and worker startup, `FORGE_WEBHOOK_EGRESS` is validated as `public` (the
default), `private-allow`, or `allowlist`. The legacy
`FORGE_WEBHOOK_ALLOW_PRIVATE_TARGETS=1` enables `private-allow` only when the new
setting is unset. `FORGE_WEBHOOK_PRIVATE_CIDRS` accepts up to 128 comma or
whitespace separated IPv4/IPv6 CIDRs; each address and prefix is validated even
when the selected policy does not use the list. `allowlist` requires at least
one CIDR. Invalid configuration stops startup before the web listener or worker
claims jobs.

## 7. Sandboxed PR build checks (`packages/sandbox`)

Every PR push queues an isolated build check. It does not launch a live app preview. Build execution requires Docker. Adapters are feature-detected at runtime:

- **Docker adapter** (when Docker is up): extract a `git archive` snapshot into a non-root container with a read-only root, read-only source, bounded tmpfs, CPU/memory/PID limits, and dropped capabilities. The runner supports npm with `package-lock.json`/`npm-shrinkwrap.json` (or version ranges when no lockfile exists) and pnpm with a frozen lockfile using runner-pinned pnpm 9.15.4; Yarn/Bun lockfiles and unsupported dependency URLs are rejected. Safe local `file:` dependencies and in-repository pnpm workspaces are allowed. It checks package manifests and lockfile URLs, removes the repo's `.npmrc`, pins the registry to `registry.npmjs.org`, and disables lifecycle scripts while downloading dependencies. After downloads, it disconnects the container from Docker's network and verifies that no network remains before rebuilding dependencies and running the repository's build script. Logs stream to the PR page. Repository Dockerfiles are rejected; they must not be passed to the host Docker daemon.
- Live preview startup allows up to 60 seconds for Docker to create each workspace keeper, runtime, and access-proxy container; app readiness is then checked separately with its own bounded health wait. This avoids treating a slow Docker daemon response as a failed preview before the container has had a chance to start.
- **Process adapter**: does not execute repository-controlled code. It reports a build as unavailable when Docker is absent. This avoids treating a scrubbed child process as a security boundary. Logs stream → `job_events` → SSE → PR page.

## 8. Auth & sessions

- Hand-rolled, dependency-light auth (deliberate: small auditable surface): versioned scrypt password hashing (N=2^15, parameters recorded in the hash string for future upgrades), DB-backed sessions (sha256-hashed tokens at rest), `forge_session` httpOnly cookie.
- **PATs**: generated in the UI, shown once, stored sha256-hashed, optionally expiring (`expiresAt`), soft-revoked (`revokedAt`) and rejected immediately after.
- **SSH keys**: managed + revocable in UI (title, fingerprint, publicKey) — these authenticate the SSH git transport (public-key blob match + signature verification); HTTP with PATs is the other transport.
- Account sign-out requests abort after 10 seconds. A timeout restores the sign-out control and announces an accessible retry error instead of leaving the account menu stuck in a loading state.
- Account settings cancel the initial SSH-key, PAT, and 2FA reads when the settings panel unmounts; aborted bootstrap responses do not update stale page state.
- Repository settings abort their in-flight read when repository navigation changes or the page unmounts. Loaded settings and errors are keyed by repository so a late response cannot be shown for the next route.
- Branch-protection settings use a native form so Enter submits, and clear a rejected-save message as soon as the draft changes. Browser coverage verifies server validation, authorization and temporary service failures preserve the draft, followed by a successful retry.
- The unread notification badge keeps its last confirmed count on summary-fetch failures, exposes an accessible retry control, and clears the failure state after a successful refresh.
- Repository social controls are keyed by organization and repository, so client navigation between repositories remounts their optimistic star/watch/fork state from the destination's server data. The browser flow verifies counts update when navigating from a fork back to its source without a document reload.
- Repository App Router navigation shows bounded progress and retries a stalled route once as a document load. If the address bar already committed the requested file-tree URL but its tree did not render, recovery replaces that stale history entry; if the URL itself did not commit, recovery assigns the destination so Back still returns to the source page.
- Commit detail parent links remain client navigations; browser coverage verifies Back and Forward through a commit, its parent, and the commit list.
- New-repository creation arms a bounded document fallback after the server accepts the repository. The fallback timer is cleared when the form unmounts, so leaving the form during a stalled route cannot trigger a delayed navigation; browser coverage verifies one recovery for an aborted RSC route and none after navigating away.
- Pull-request live logs announce only connection-state changes through an atomic status region; event totals stay visual-only while individual log lines remain in the log region. The collapsible summary wraps on narrow screens and retains native keyboard activation.
- **2FA (TOTP, RFC 6238)**: dependency-light implementation in `@forge/db` (`totp.ts`) — HMAC-SHA1 via node:crypto, hand-rolled base32, ±1 period skew window, timing-safe compare. Secrets are AES-256-GCM encrypted at rest under a key derived from `FORGE_SECRET` (set it in production; without it the per-process hook token is used, which means secrets must be re-enrolled after a restart). Login is two-stage: a valid password on a 2FA account returns `{ totpRequired: true }` without a session; the client re-submits with a 6-digit code or a single-use recovery code (8 issued at enrollment, sha256-hashed at rest). Recovery codes can be regenerated after authenticator verification; replacement is conditional on the current secret, code set, and TOTP counter so concurrent changes cannot overwrite one another, and a TOTP counter cannot rotate the set twice. Failed code attempts count against the brute-force limiter.
- **Audit log**: append-only `audit_log` table (actor, action, target, best-effort IP, structured data; never secrets). Writers are wired into auth events, PAT/SSH-key lifecycle, repo create/delete, org membership, PR merge/approvals, settings and webhook changes, and 2FA enable/disable/recovery-code rotation. `recordAudit` never throws into the caller. `GET /api/audit` returns the caller's own events.

## 9. UI structure (Next.js App Router)

Dark-mode-first, Linear-inspired, keyboard-first (⌘K command palette, `c`/`i` shortcuts, vim-style list navigation).

The command palette and repository file finder are viewport-bounded dialogs. Their result lists expose listbox/option semantics with keyboard-managed active descendants, and the file finder truncates long paths without widening the dialog. Compare-page branch selectors keep focus in the combobox input, expose the active option through `aria-activedescendant`, and support ArrowUp/ArrowDown, Home/End, Enter, and Escape.

The repository branch switcher validates each search page before updating its options: the response must contain at most 50 unique, non-empty branch names and a null or non-empty cursor. Invalid pages enter the same accessible error state as failed requests, with a retry action; browser coverage injects a malformed page and verifies successful recovery.

Webhook settings validates each hook and its recent delivery records before rendering response data. It bounds the list to 20 hooks and 10 deliveries per hook, checks required fields and allowed event/status values, and keeps malformed responses in the existing accessible retry state.

Issue lists use cursor pagination while preserving the current search and state filters; browser coverage traverses all 501 matching issues across 17 pages.

Routes:
- `/` — dashboard (repos, activity, open PRs)
- `/login` — sign in
- `/[org]/[repo]` — code: file tree, syntax-highlighted viewer, branch switcher, commit history
- `/[org]/[repo]/commits` and `/commits/[sha]` — branch commit history (with tags) and per-commit diff pages
- `/[org]/[repo]/compare` — branch × branch compare: commit list + full diff + "open PR"
- `/[org]/[repo]/pulls` and `/pulls/[number]` — diff viewer, inline comments (human + AI), merge strategies (merge/rebase/squash), preview card + live build logs, risk card
- Live preview links disappear from an already-open PR page when their expiry time passes; returning to a backgrounded tab rechecks expiry, and the preview proxy independently rejects expired requests with HTTP 410.
- Human inline comments persist their diff path, line, and side; a rejected submission keeps its draft for retry, while a successful response refreshes the PR thread. Browser coverage waits for the successful RSC refresh before asserting the comment is rendered, then reloads the page to verify persistence.
- `/[org]/[repo]/issues` and `/issues/[number]` — intent board, keyboard nav, statuses, AI plan
- `/[org]/[repo]/ask` — semantic codebase Q&A
- `/search` — global semantic search
- Global search retains its query when validation or providers fail, and query/mode changes abort and clear stale work. Browser coverage checks the in-progress announcement, semantic and literal empty states, invalid input, provider failures, and retry while preserving mode and regex settings.
- `/settings` — SSH keys + PATs
- `/new` — new repo

Repo header: star / watch / fork buttons (optimistic counts), fork lineage shown on
both fork and source. Repo settings: branch protection + webhooks panel (create with
secret shown once, delivery log, delete).

PR merges are serialized by repository and target branch. The handler rereads the PR after taking the lock, so duplicate merge requests return a stable `409` after the first succeeds. A non-fast-forward push race returns a `409` with refresh and conflict-resolution guidance.

## 10. Migrations & running

- Schema changes are versioned under `apps/web/drizzle`. Generate with `pnpm db:generate`, review the SQL and metadata, then apply with `pnpm db:migrate` (also run by the server at startup). `pnpm db:push` is available for local schema work; production upgrades should use the versioned migration runner. Push-era databases are adopted only when the runner can verify their existing objects; unsafe drift fails with an actionable error.
- `pnpm bootstrap` — bootstraps a checkout: installs dependencies, creates `.env`, creates the database, applies migrations, seeds demo data, and can install Chromium (`--with-browser`).
- `pnpm check:env` — checks Node.js, pnpm, `.env`, PostgreSQL/schema, storage, and optional Redis/Docker/Chromium.
- `pnpm dev` — boots the custom server (Next + Git HTTP + in-process worker) and loads `.env` through `scripts/dev.sh`.
- `pnpm worker` — standalone worker process (production split).
- `pnpm seed` — demo org, users, repos, issues, open PRs (one with a deliberately vulnerable diff so the AI reviewer has something to catch).
- `pnpm db:migrate` / `pnpm db:generate` / `pnpm backup` — schema and backup commands; `scripts/with-env.sh` loads `.env` for commands that need it, and exported environment variables take precedence over `.env`.
- `scripts/README.md` documents the helper scripts and their flags.

## 11. Security notes

- Bare repos live under `FORGE_STORAGE_ROOT` (default `apps/web/data` from the repository root, or `data` when running from `apps/web`), outside any static route exposure.
- `PATH_INFO` is validated (`^[a-z0-9][a-z0-9-]{0,38}/[a-z0-9][a-z0-9_.-]{0,99}\.git$`) **and** checked against the DB before `git http-backend` spawns — no path traversal, no unauthenticated listing.
- Push requires PAT with `repo:write`; pulls require `repo:read` or public visibility.
- All SQL through Drizzle's parameterized builder; raw SQL only for the cosine function definition and queue claims (parameterized).
- Preview runner: sanitized env, timeouts, output caps, process-group kill, lifecycle-script prescan.

## 11b. Load profile (measured)

ApacheBench against the production build (NODE_ENV=production, single
process, local Postgres):

| Path | Concurrency | rps | p50 latency | Failures |
|---|---|---|---|---|
| `/healthz` | 10 | 8,672 | 1.2ms | 0 |
| `/` (dashboard, DB-backed) | 20 | 208 | — | 0 |
| `/` (dashboard) | 50 | 276 | 3.6ms | 0 |
| `/` (dashboard) | 100 | 300 | 3.3ms | 0 |

Throughput scales near-linearly to 100 concurrent connections — the
default 20-connection pg pool is not the bottleneck at page-shaped loads. Dev-mode
(`next dev` on-demand compilation) measures ~32 rps; always benchmark
the production build.

## 11c. Adversarial audit history

Three independent adversarial review rounds; 33 findings total (4 critical),
all fixed and pinned by regression tests:

- **Round 1** (core): dash-incompatible hook escaping, multi-branch protection matching bug, org-create race escalation, SSE channel-key mismatch, job_runs columns never written.
- **Round 2** (security): raw-route stored XSS (html now text/plain + sandbox CSP everywhere), git grep flag-injection DoS (`-e` backstop + dash rejection + 30s exec timeout), CODEOWNERS regex backtracking (escape-then-translate), createTag flag injection (sha-named/branch-colliding tags rejected).
- **Round 3** (regressions from the final live check): empty-base AI review and merge crashes (first-push-of-empty-repo path), migration journal adoption lying about ALTERed columns (ALTERs never adopt; multi-table baselines fail loudly).

## 12. Testing & verification

- `pnpm typecheck` — tsc across the monorepo
- `pnpm test` — Vitest unit and integration suites. Integration coverage boots real servers and drives real git where relevant:
  - **unit-engines**: diff parser (line anchors, add/remove/rename), deterministic heuristic review (secrets/eval/missing tests/risk), local embedder (unit vectors, similarity ordering, determinism), lifecycle-script prescan
  - **unit-queue-sse**: SKIP-LOCKED claim exclusivity, retry-until-max-attempts, sandbox host-execution refusal, `curl|sh` postinstall blocking, `git archive` extraction fidelity
  - **e2e-git-flow**: register→PAT, repo create, empty-repo clone → first push, intent API, `i1-*` branch push → auto-PR, manual PR open + duplicate 409 + no-diff 400, AI review comments, preview build, anonymous push rejected (no keychain replay), squash merge, semantic index + Q&A citations
  - **e2e-auth-issues**: anonymous 401s, register/login/logout, weak-password rejection, session-scoped keys/PATs, UI page rendering (dashboard/org/repo/file view), PR close/reopen → intent status sync, human comments, merge → intent done
  - **e2e-security**: private-repo page gating (anon + non-member), search leakage, org takeover 403, forged hook-token 403, webhook private-target rejection, SSE session required, PAT create→use→revoke→rejected, SSH key delete, read/write/admin role enforcement across private reads, repo creation, Git HTTP push, member management, and branch protection, login brute-force lockout (429 + Retry-After)
  - **e2e-new-features**: star/watch toggles + counts + 401s, fork mirrors git data with lineage + collision suffixing, commits list/detail/compare pages, SSH transport (clone, push→DB sync, unknown-key rejection, private-repo ACL), webhooks (ping/push HMAC signatures, delivery log, non-http rejection, in-flight deletion cleanup and retry denial, delete stops later delivery)
  - **e2e-enterprise**: rebase merge through the protected-branch approval gate, intent plan/scaffold pipeline incl. idempotency and branch DB sync, webhook failure delivery recording, queue-reaper recovery of stale-active jobs, repo deletion removing the on-disk bare repo, audit-log coverage and scoping, and the full TOTP 2FA cycle (enroll, challenged login, wrong-code rejection, recovery-code single use, disable)
- `pnpm check` — lint, typecheck, workspace build, production dependency audit, and the full Vitest suite.
- `pnpm test:browser` — production-built Chromium flows; install the browser with `pnpm test:browser:install` when needed.
- `pnpm test:recovery` — backup, migration, and worker recovery coverage.
