# Security model

Forge's security posture is designed for self-hosting: your data, your
network, one process you can audit. This document is the operator-facing
map of what is enforced and where.

## Authentication

| Factor | Storage | Notes |
|---|---|---|
| Password | scrypt, versioned params (`scrypt:N:r:p:salt:hash`), N=2^15 | params recorded in the hash for future upgrades |
| Session cookie | sha256 of token at rest, httpOnly, secure in production, sameSite=lax, 30d | a DB leak does not yield usable sessions |
| PAT (git/API) | sha256 at rest, optional expiry, soft revocation | shown once at creation |
| SSH key | public key blob + fingerprint; byte-match + signature verify | key auth only — no password SSH |
| TOTP 2FA | AES-256-GCM encrypted secret (`FORGE_SECRET`-derived key) | RFC 6238, ±1 period skew, atomic replay guard shared across replicas; replacing an active factor requires disabling it with a current TOTP or unused recovery code; 8 single-use recovery codes (sha256 at rest) |

**Brute-force limiting**: 5 failed logins per email and verified client IP
per minute → 429 with `Retry-After`. Concurrent checks reserve a slot before
password or code verification; successful checks release their own slot and
clear completed failures without removing checks still in progress. Covers
password and 2FA-code stages, and TOTP or recovery-code attempts to disable
2FA. Login requests are also capped at 300 per verified client IP per minute
by default (`FORGE_LOGIN_IP_RATE_LIMIT`), limiting sprays across many account
names. Signup is limited to 20 valid attempts per client IP per 15 minutes by
default. In-memory by default; **Redis-shared across replicas when
`REDIS_URL` is set**.

When multiple Forge installations use the same Redis service, configure a
distinct `FORGE_DEPLOYMENT_ID` for each installation and use that same value on
all of its web replicas. This namespaces authentication rate-limit keys, SSE
fanout channels, and stream-quota leases so one installation cannot consume or
receive another installation's Redis-backed state. If unset, the namespace is
`default` for backwards compatibility.

### SSE lease recovery

Postgres stores the expected SSE lease epoch for each deployment. If Redis loses
that epoch, Forge installs a deployment-scoped recovery guard and rejects new
shared SSE reservations for one 60-second lease lifetime. Active streams close
when their next Redis lease renewal observes the recovery state. Let the guard
expire automatically whenever possible; a Redis outage or restart can also
cause streams to close while Redis reconnects.

For incident inspection, use `SCAN` with the deployment prefix rather than
`KEYS` on a shared Redis service. The guard key is
`forge:<URI-encoded-deployment-id>:sse:lease-recovery`; the expected epoch is
`forge:<URI-encoded-deployment-id>:sse:lease-epoch`. Replace the placeholder
with the encoded `FORGE_DEPLOYMENT_ID` (or `default` when unset). Do not delete
the epoch marker: its absence triggers recovery again.

Manual guard deletion is an emergency action only. Delete the guard only after
Redis is healthy, every replica has reconnected, and at least 60 seconds have
passed since the last lease-state loss so old streams have had time to close.
Deleting it sooner removes the fail-closed window and can temporarily admit
replacement streams while old connections are still draining. If an operator
must clear it after verifying that window, remove only the deployment's guard
key; do not flush Redis or delete per-user lease keys:

```bash
redis-cli -u "$REDIS_URL" DEL 'forge:<URI-encoded-deployment-id>:sse:lease-recovery'
```

The `/metrics` endpoint reports process-local Redis/SSE and worker counters with
fixed metric names and labels. Worker labels use a fixed queue allowlist and
validation stages; payloads and job, user, or repository identifiers are never
included. The web endpoint is available over loopback without a token. A
standalone worker exposes the same counters only when
`FORGE_WORKER_METRICS_PORT` is configured, and binds to loopback by default.
Remote scraping is denied unless `FORGE_METRICS_TOKEN` is configured and sent
in the `X-Forge-Metrics-Token` header; configure a high-entropy secret and keep
the endpoint behind trusted network controls.

The custom Node server trusts `X-Forwarded-For` only when the direct socket peer
matches `FORGE_TRUSTED_PROXY_CIDRS`, and then only accepts one valid IP address.
Configure the last proxy to overwrite that header. Without trusted proxy config,
Forge uses the socket peer, so clients behind one proxy share signup and login
IP buckets.

Login and signup accept JSON request bodies up to 16 KiB. Fields are
type-checked and bounded before expensive password work or database writes;
new signup passwords may contain up to 1,024 characters. Existing login
passwords remain usable up to the request-body limit. Signup commits the
account, first session, and registration audit event in one transaction, so a
failed session write leaves no partial account.

## Authorization

`apps/web/src/server/role-policy.ts` defines the shared read/write/admin rules;
`authz.ts`, Git HTTP, Git SSH, and SSE apply those rules at their entry points:

| Role | Private repo read and clone | Repo changes and Git push | Membership and protection settings |
| --- | --- | --- | --- |
| `read` | Yes | No | No |
| `write` | Yes | Yes | No |
| `admin` | Yes | Yes | Yes |
| No org role | Public repositories only | No | No |

The organization owner always acts as an admin and cannot be removed or
demoted. Public repositories remain readable without an account. Git pushes
require a PAT with `repo:write` over HTTP or a registered SSH key, plus an org
`write` or `admin` role. Write and admin roles can manage webhooks; only admins
can manage membership, branch protection, or delete repositories. Read access
to private repositories also permits their private SSE channels;
`pr-activity` carries only contentless ticks.

## Git transport hardening

- URL suffixes whitelisted (`info/refs`, `git-upload-pack`, `git-receive-pack`, dumb-HTTP object paths) before `git http-backend` spawns — percent-encoded traversal cannot reach `PATH_INFO`.
- Branch protection enforced in a `pre-receive` hook (protected list synced into git config): rejects direct updates, non-fast-forwards, deletions; only the merge route's controlled push may cross, via a marker scrubbed from both transports' environments.
- Every `git` invocation goes through typed, argv-array wrappers with a 30-second timeout.
- `grep`/blame input is dash-rejected and passed after `-e`/`--` separators; CODEOWNERS patterns are escaped-then-translated (no attacker regex interpolation).

## Webhook delivery

- HMAC-SHA256 (`X-Forge-Signature`) per hook secret.
- Egress policy: `public` (default) / `private-allow` / `allowlist` + `FORGE_WEBHOOK_PRIVATE_CIDRS`.
- DNS resolved and **pinned per request** (rebinding-safe), no redirects, 10s timeout, 64KB response cap.
- Failures are logged per delivery; manual redelivery is audited.

## Content serving

- Raw files: HTML is forced to `text/plain`; **every** raw response carries
  `Content-Security-Policy: …; sandbox` (opaque origin — no script, no
  same-origin access). Filenames are quote-escaped in `Content-Disposition`.
- All user text renders through the hand-rolled Markdown component:
  no HTML passthrough, `https?://`-only links with `rel="noopener noreferrer"`.

## Sandbox image updates

Sandbox build, preview runtime, and preview proxy containers use the
multi-platform `node:22-alpine` manifest pinned by digest in
`packages/sandbox/src/docker.ts`. PostgreSQL images in Compose and GitHub
Actions use the matching reviewed digest. To update either, check the Docker
Official Images release notes and security advisories, resolve the intended
tag's manifest index from Docker Hub, review the digest and platform list, then
update every reference in one focused change. Keep the readable tag beside the
digest, validate Compose and workflow configuration, run the affected tests
plus `pnpm check`, and record the reviewed tag, digest, date, and source in the
change description. Do not replace a digest with a tag-only reference.

## Audit log

Append-only `audit_log` rows for ~20 sensitive actions (logins and
failures, lockouts, PAT/SSH-key lifecycle, repo create/delete, org
membership changes, merges, approvals, settings and webhook changes, 2FA
enable/disable, review-thread resolution, releases, branch deletions).
`GET /api/audit` returns the caller's own events (SQL-scoped). Retention:
append-only by design; the janitor prunes other tables but never audit rows.
Repeated requests during one login lockout window create only one lockout
event, preventing blocked retries from growing this table without bound.

## Incident checklist

1. **Compromised PAT/session**: revoke in Settings (immediate effect);
   sessions can be bulk-purged via SQL `DELETE FROM sessions WHERE user_id = …`.
2. **Lost FORGE_SECRET**: 2FA users must re-enroll (recovery codes still work;
   the disable path detects undecryptable secrets and resets with an audit row).
3. **Hostile repo content**: raw serving is sandboxed. PR build containers
   fetch npm dependencies with lifecycle scripts disabled, then are disconnected
   from the Docker network before repository build scripts run. They use dropped
   capabilities, a read-only root, and read-only source mounts; the process
   adapter never executes repo code.
4. **Suspected injection**: search audit_log by actor/target; every
   authorization-relevant event is recorded with IP annotation.

## Reporting

Open an issue labeled `security` (or contact the maintainer directly for
sensitive reports). The repo's history of fixed findings is in
ARCHITECTURE.md §11c — reports are triaged with the same autonomous
labeling the product uses.
