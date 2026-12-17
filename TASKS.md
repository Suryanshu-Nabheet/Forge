# Engineering backlog

Tasks below are ordered by user impact and risk. Keep each change focused, add a test with each behavior change, and record discoveries as concrete follow-up work.

## UI/UX & Keyboard-First Polish (`apps/web`)

- [x] Keep file-finder focus on its trigger through route navigation and late superseded RSC renders; retain the focus intent until the user interacts or navigates elsewhere. The production Chromium suite passed 24/24, including the rapid-selection delayed-response regression.

- [x] Verify keyboard recovery for global code search: Enter submits, empty results render, a failed request keeps its query, retry clears the error, and changing the query or mode cancels stale requests. Focused and full production Chromium runs passed (24/24).
- [x] Add accessible release edit/delete controls with recoverable validation and loading states; verify create conflicts, failed-then-successful edits, delete confirmation/cancel, and 320px layout without overflow. The complete Chromium suite passed 25/25; `pnpm check` passed (406 app tests, 27 recovery tests; 9 + 1 skipped), with lint, typecheck, production build, and dependency audit green.

- [x] Preserve issue-comment drafts and provide a return-to-issue sign-in path when posting or replying returns 401; the isolated session-expiry browser regression passed both create and reply recovery, all 19 Chromium flows passed, `pnpm check` passed (380 application tests, 26 recovery tests; 9 + 1 skipped), root `pnpm typecheck` passed, and `pnpm test` passed (406 tests; 10 skipped).
- [x] Preserve pull-request inline-comment drafts and provide sign-in recovery after 401; the focused PR browser scenario passed 1/1, all 19 Chromium flows passed, `pnpm check` passed (380 application tests, 26 recovery tests; 9 + 1 skipped), root typecheck passed, and root `pnpm test` passed (406 tests; 10 skipped).
- [x] Give webhook create, delete, and redelivery actions a consistent expired-session sign-in path; preserve the create URL and event selection, lock retries after expiry, and label the delivery retry button for assistive technology. The focused Chromium regression and full 20-flow suite passed; `pnpm check` passed (389 application tests, 26 recovery tests, 1 skipped), standalone `pnpm typecheck` passed, and `pnpm test` passed (415 tests, 1 skipped).
- [x] Give branch deletion an expired-session sign-in path that keeps the branch and requires a fresh confirmation after reauthentication; the focused lifecycle and all 20 Chromium flows passed, `pnpm check` passed (389 application tests, 26 recovery tests, 1 skipped), standalone `pnpm typecheck` passed, and `pnpm test` passed (415 tests, 1 skipped).
- [x] Give issue planning and scaffold actions an expired-session recovery path, lock actions until reauthentication, and verify the issue remains actionable after login; the isolated regression and full 21-scenario Chromium suite passed, `pnpm typecheck` passed, `pnpm test` passed (415 passed, 1 skipped), and the recovery suite passed (26 passed, 1 skipped). `pnpm check` passed lint, typecheck, build, and audit, but its app suite hit one load-sensitive 120-second organization-member test timeout (388/389); the same case passed in the root test run.
- [x] Abort older live-log pagination when its PR panel unmounts; use a delayed response to verify an in-app switch from PR #1 to PR #2 cancels the request and cannot add PR #1 history to PR #2. Focused pull-request browser lifecycle passed 1/1, including review and merge assertions; lint, typecheck, browser TypeScript, and the production browser build passed. The full Chromium run stopped on a separate star/fork navigation timeout after 12 scenarios.
- [x] Reconcile organization member controls after 401 responses: offer a return-to-organization sign-in path, disable mutations while the session is expired, and retain the authoritative roster until reauthentication. The isolated Chromium scenario passed 1/1 for role change, member removal, unchanged roster after each 401, successful reauthentication, and owner-role/removal protections; lint, workspace typecheck, and browser TypeScript checks passed, and the isolated production Chromium build passed.
- [x] Cover webhook settings loading, error retry, and empty states at 320px; retry with Enter, verify focus, operate the URL/event controls by keyboard, and assert no horizontal overflow. The isolated Chromium flow passed 1/1; lint, workspace typecheck, browser TypeScript, and the production browser build passed.
- [x] Recover star, watch, and fork controls after 401s with a return-to-repository sign-in link; lock all controls until reauthentication and retain server counts. The isolated Chromium flow passed 1/1 across all three actions, confirmed the controls recover after login, and verified all three counts remain zero after reload; lint, workspace typecheck, browser TypeScript, and the production browser build passed.

- [x] Make command-palette arrow navigation wrap and support Home/End, with browser coverage.
- [x] Add repository-route loading feedback that preserves client-side navigation; cover folder, issue, and pull-request transitions in the browser suite.
- [x] Announce stale branch-deletion failures accessibly and require reconfirmation with the latest branch tip.
- [x] Make keyboard shortcuts discoverable from the command palette and help UI.
- [x] Keep repository issue counts current after client-side issue creation.
- [x] Keep pull-request tab counts current after close, reopen, and merge, including stale refresh responses.
- [x] Keep pull-request actions aligned with authoritative close, reopen, and merge versions when stale refreshes arrive; verify the complete lifecycle in Chromium.
- [x] Cover successful branch deletion through the browser UI, in addition to API and stale-tip conflict coverage.
- [x] Keep repository progress feedback from interrupting branch-switcher navigation; verify the query route in the browser suite.
- [x] Ensure branch-switcher selections commit after a successful RSC response; cover repeated branch switches and history navigation.
- [x] Keep file-finder keyboard route changes and browser history in sync with the repository tree.
- [x] Keep repository issue counts correct after closing or reopening an issue from its detail page.
- [x] Announce live repository issue and pull request count changes to assistive technology.
- [x] Verify keyboard help on narrow viewports and with keyboard-only navigation.
- [x] Show confirmed pull-request reviews immediately and announce approval changes accessibly.
- [x] Show confirmed issue comments and replies immediately after posting.
- [x] Test repository progress behavior for browser back/forward and interrupted navigation; fall back to one bounded document load when a repository link does not commit.
- [x] Keep repository navigation recovery armed until the browser URL commits; reproduce valid RSC responses with a blocked history update and verify one bounded document fallback.
- [x] Track privacy-safe repository client-navigation fallback counts with fixed reason labels; browser coverage verifies one count before the bounded document fallback navigates to its target.
- [x] Add ArrowUp/ArrowDown, Home/End, Enter, and Escape support to the compare branch combobox, with active-descendant semantics and browser coverage (focused setup-plus-interaction run passed 2/2; the complete 14-flow Chromium suite passed).
- [x] Abort repository-settings reads when navigating between repositories and prove a late response cannot replace the current repository's settings; the isolated Chromium flow passed (1/1) and verified cancellation plus repository-specific values.
- [x] Reset star/watch/fork state when client navigation switches repositories; the full 17-scenario Chromium suite verified navigation from a fork back to its source updates all three counts without a document reload.
- [x] Clear the new-repository fallback navigation timer on unmount; the focused Chromium setup flow verified exactly one document fallback after an aborted RSC route and no delayed navigation after leaving the form.
- [x] Validate branch-search response JSON before rendering it and keep malformed responses in a recoverable error state; parser unit cases passed and the Chromium malformed-response/retry flow passed (1/1).
- [x] Validate each webhook and delivery record before rendering the response; parser unit tests, the isolated malformed-delivery/retry flow, `pnpm check`, standalone typecheck/build/tests, and the full 17-scenario Chromium suite passed.
- [x] Stabilize pull-request inline-comment rendering assertions by waiting for the successful PR RSC refresh after the HTTP 200 post; the full 17-scenario Chromium suite passed, including retry, rendered comment, reload, review, and merge checks.
- [x] Keep file-finder links and listbox keyboard semantics accessible to screen readers.
- [x] Verify repository loading announcements and progress state with reduced-motion settings.
- [x] Reconcile optimistic issue and pull-request status after refresh errors or external updates.
- [x] Refresh issue status and sidebar controls from the read-authorized issue API when a repository tab regains focus; keep a stalled refresh from blocking the queued retry.
- [x] Keep client route transitions intact while carrying new pull-request counts into the destination and announcing them accessibly.
- [x] Cover focus restoration and Escape behavior when file-finder navigation succeeds or fails.
- [x] Add repository and workflow error boundaries with accessible retry controls and browser coverage.
- [x] Cover personal access token creation, one-time token display, revocation, and rejection of a revoked token in Chromium.
- [x] Cover SSH key validation and removal in the browser, then clone a repository through the newly registered key.
- [x] Cover browser-based TOTP enrollment, challenged login, and recovery-code use from end to end.
- [x] Add browser coverage for commit history, commit detail, branch comparison, and blame navigation.
- [x] Keep commit, compare, blame, and inbox links on the client router; verify back/forward navigation preserves the selected repository state.
- [x] Show Git diff and commit-list failures as recoverable errors on commit and compare pages instead of reporting an empty result.
- [x] Cover root, merge, binary, rename, and oversized-file states in commit and blame views through browser or focused integration tests.
- [x] Exercise repository star, watch, and fork controls in Chromium, including failed requests, login redirects, and count updates.
- [x] Announce repository social-action failures to assistive technology and cover the error recovery path.
- [x] Cover organization member role changes and removals in Chromium, including protections for the organization owner.
- [x] Verify organization repository search and cursor pagination retain filters across navigation and show empty/error states clearly.
- [x] Cover inbox loading failure recovery and ensure marking notifications read keeps the unread filter and badge counts synchronized.
- [x] Announce pull-request merge, status, review, and comment failures to assistive technology; cover recovery after each failed action.
- [x] Announce issue sidebar mutation failures and verify retry preserves issue edits and selected labels.
- [x] Key issue sidebar state by repository and issue identity; verify each issue renders its own title, description, and labels after navigation.
- [x] Add previous/next issue navigation and reset unsaved client state on same-segment issue transitions; verify both directions in Chromium.
- [x] Isolate branch search recovery and branch directory/API pagination from the shared product fixture; both Chromium flows now create and remove their own account, organization, and repository. Focused branch spec passed 2/2; the full Chromium suite passed 17/17; `pnpm check` passed (389 application tests, 26 recovery tests, 1 skipped); standalone `pnpm typecheck` passed; `pnpm test` passed (415 passed, 1 skipped).
- [x] Isolate issue-list pagination from the shared product fixture; the Chromium flow creates a unique account, organization, repository, and 503 issue rows, verifies all 501 matching open issues across 17 pages, then removes the fixture organization. Focused test passed; full browser suite passed 17/17; `pnpm check` passed (389 application tests, 26 recovery tests, 1 skipped); standalone `pnpm typecheck` passed; `pnpm test` passed (415 passed, 1 skipped).
- [x] Isolate global and organization repository-search browser flows from the shared product fixture; provision and clean their own account, repositories, and organization. The flow also verifies command-palette selection, global and organization filters, cursor pagination in both directions, history navigation, empty states, and fixture cleanup. Focused Chromium test passed 1/1; full Chromium suite passed 18/18; `pnpm check` passed (389 application tests; 26 recovery tests, 1 skipped); standalone `pnpm typecheck` passed; root `pnpm test` passed (415 tests, 1 skipped).
- [x] Keep file-finder focus aligned with the final route during rapid selections and clear pending focus when navigation unmounts; the focused Chromium flow passed, the full Chromium suite passed 18/18, `pnpm check` passed (lint, typecheck, production build, dependency audit, 389 app tests, 26 recovery tests with 1 skipped), standalone `pnpm typecheck` passed, and `pnpm test` passed (415 tests, 1 skipped).
- [x] Handle expired sessions during issue status mutations with an accessible sign-in recovery path, no stale optimistic state, and locked follow-up actions; the isolated Chromium regression passed 1/1 and the full browser suite passed 19/19; `pnpm check` passed (lint, typecheck, production build, dependency audit, 389 app tests, 26 recovery tests with 1 skipped), standalone `pnpm typecheck` passed, and `pnpm test` passed (415 tests, 1 skipped).
- [x] Stabilize browser back navigation from a commit detail through parent commits to the commit list; the full 17-scenario Chromium suite passed the detail → parent → list Back/Forward regression flow.
- [x] Preserve Back navigation when a repository tree route commits its URL but fails to render; use a replacing document recovery for the stale same-URL entry and verify one fallback plus Back to the prior branch (focused registration-plus-PR Chromium run passed 2/2).
- [x] Verify command-palette and file-finder keyboard navigation at 320px and 200% zoom; the browser flow passed dialog-bound checks, keyboard result selection, focus restoration, and file-finder recovery at 320px and 640 CSS pixels (the typical content width at 200% zoom). The existing command-palette 320px flow also remains covered.
- [x] Bound account sign-out to 10 seconds; verify a stalled logout restores the enabled control and announces an accessible retry in Chromium (focused browser case passed; `pnpm check`: 359 app tests passed, 3 skipped, 24 recovery tests passed; root typecheck passed; root tests: 383 passed, 3 skipped).
- [x] Cancel the initial account-settings SSH-key, PAT, and 2FA requests on unmount; verify stalled requests abort during client navigation and cannot update stale settings state in Chromium (focused browser case passed; `pnpm check`: 359 app tests passed, 3 skipped, 24 recovery tests passed; root typecheck passed; root tests: 383 passed, 3 skipped).
- [x] Make stale notification-badge refresh failures discoverable and retryable without replacing the last known unread count; focused Chromium coverage passed, `pnpm check` passed (359 app tests, 3 skipped; 24 recovery tests), standalone typecheck passed, and root `pnpm test` passed (383 tests, 3 skipped).
- [x] Re-run the full Chromium pull-request flow after isolating earlier slow setup and issue-list coverage; the inline comment retry, render, reload, review, and merge checks passed with the complete 14-flow suite.
- [x] Split issue-list pagination beyond 500 matches into its own browser scenario; verify all 501 results across 17 pages, retain the search and state filters, and clean up fixture rows (focused and full Chromium runs passed).
- [x] Hold scaffold API responses in the browser flow until its busy announcement and disabled state are observed; verify malformed-success recovery and successful retry deterministically (full Chromium suite passed).
- [x] Give the cold Chromium production build a 10-minute startup limit and grant only the long account-setup and issue/settings flows additional test time; full Chromium suite passed all 14 scenarios.
- [x] Verify live-log connection state and replay recovery with keyboard-only navigation and screen-reader announcements at narrow viewport widths; full Chromium suite passed (12 scenarios), including keyboard activation, atomic status announcements, reconnect replay, and 320px summary overflow. Make the PR fallback assertion tolerate a document navigation and isolate the late account-recovery scenarios. `pnpm check`: 359 application tests passed, 3 skipped; 24 recovery tests passed; standalone typecheck passed; root `pnpm test`: 383 passed, 3 skipped.
- [x] Reconcile repository star/watch state when client navigation reuses the repository layout; verify fork-to-upstream navigation and counts in Chromium.
- [x] Add cursor pagination to the inbox so users can reach activity older than the latest 50 notifications.
- [x] Recover manual pull-request creation when a valid RSC response does not commit; emit the repository navigation intent and retain the bounded document fallback.
- [x] Recover successful issue creation with a bounded document fallback when the client route does not commit; verify an interrupted RSC request triggers one document navigation.
- [x] Recover successful repository creation with a bounded document fallback when the client route does not commit; verify an interrupted RSC request triggers one document navigation.
- [x] Keep issue title and description views in sync after a successful edit even when the refreshed server snapshot is stale; verify the saved values survive reload.
- [x] Verify issue-list cursor pagination reaches all matching records beyond 500 while preserving state and search filters in Chromium.
- [x] Paginate profile repository lists after applying the viewer's visibility filter; cover older public repositories behind newer private rows and both cursor directions.
- [x] Add cursor pagination to profile activity beyond the latest 20 events.
- [x] Add cursor pagination to the personal audit feed beyond the latest 200 events.
- [x] Paginate pending review requests beyond the current 20-item inbox cap and keep the review count accurate.
- [x] Tell users when global literal search scans only the most recently updated repository window and provide a way to continue.
- [x] Link global literal-search matches directly to the matching repository file and line.
- [x] Show the branch searched in global literal results and clearly state that the current search covers default branches.
- [x] Verify literal-search pagination preserves private-repository visibility rules for owners, members, and anonymous callers.
- [x] Verify marking notifications read persists after reload and keeps the server-rendered inbox badge accurate.
- [x] Cover a failed mark-all-read request and verify unread rows and filter state remain available for retry.
- [x] Exercise a partial account-settings load failure and verify retry refetches keys, tokens, and two-factor state together in Chromium.
- [x] Give organization member loading explicit empty, failed, and retry states; announce mutation failures and cover recovery.
- [x] Make inline pull-request comment and thread-resolution failures announce to screen readers; cover retry outcomes.
- [x] Announce implementation-plan and scaffold action success, failure, and pending state accessibly; cover keyboard-only feedback (CI run 234 passed).
- [x] Prevent simultaneous plan requests from queuing duplicate workers or consuming multiple AI quota slots; cover active and concurrent retries.
- [x] Announce plan-polling timeouts with a clear recovery path and refresh the issue page only when the plan reaches a terminal state (CI run 234 passed).
- [x] Expose connecting and reconnecting states for pull-request job logs; verify reconnects do not lose or duplicate displayed lines.
- [x] Restore keyboard focus to the originating inline-comment control after canceling or posting a comment.
- [x] Make webhook settings recover from rejected initial loads instead of remaining on an indefinite loading message.
- [x] Ignore stale global-search responses when the query or search mode changes; cover out-of-order responses.
- [x] Let code Q&A select a branch and bind status, rebuild, and answers to that branch; cover a non-default branch.
- [x] Add retry and empty states when code Q&A cannot load repository branches or the selected branch disappears.
- [x] Announce issue, pull-request, and release submission failures while preserving form values; cover correction and retry.
- [x] Render pull-request descriptions as Markdown on the detail page and verify formatting in the browser.
- [x] Add a browser flow for publishing a release and verifying its tag target, notes, prerelease state, and permission denial.
- [x] Cover a release retry after the tag was created but the browser lost the response, and keep the result clear without duplicating the release.
- [x] Keep release publishing navigation reliable after normal success and a successful retry when the response was lost; verify the browser route and release list.
- [x] Verify registration handles and repository slugs use valid browser patterns and reject invalid values in Chromium.
- [ ] Audit repository tree keyboard and screen-reader behavior, including expanded folders, selected files, and branch changes; add focused Chromium coverage for the accessible interaction contract.
- [ ] Cover the command palette open, search, arrow navigation, selection, Escape, and focus-return lifecycle across route changes and narrow viewports.
- [ ] Exercise account two-factor setup, recovery-code rotation, disable confirmation, and expired-session recovery in browser tests.
- [ ] Verify repository settings save, validation, and retry states remain understandable and keyboard-operable after network and authorization failures.
- [ ] Cover text and semantic search loading, empty, invalid-query, provider-failure, and retry states without losing the current query or mode.

- [x] Add a root `global-error.tsx` boundary for root-layout failures with focused accessible recovery and a home link; production build and focused Chromium recovery test passed.
- [x] Add a root `not-found.tsx` page with clear home and search navigation; cover direct navigation to a missing route.
- [x] Keep repository and unread-count queries out of the shared layout render path; verify accessible delayed loading for dashboard, search, profile, and organization routes while preserving missing-route HTTP 404 responses.

## Core Git, PRs & Issue Workflows (`packages/git`, `packages/jobs`, `packages/db`)

- [x] Crash the post-receive reconciliation after a Git ref update and before database sync; restart the server and verify startup repair restores the commit, branch, and PR head while queuing exactly one review, preview, and semantic-index job. A repeated no-op reconciliation leaves PR identity and job counts unchanged; `tests/e2e-git-flow.test.ts` passed 20/20. `pnpm check` passed (build, audit, 391 app tests, 26 recovery tests with 1 skipped), root `pnpm typecheck` passed, and `pnpm test` passed (417 tests, 1 skipped).
- [x] Serialize branch-protection settings changes with the final PR merge policy check, Git ref update, and metadata commit; a deterministic receive-hook barrier verified settings waits for an in-flight merge, and `tests/e2e-enterprise.test.ts` passed 36/36. `pnpm check` passed (build, audit, 391 app tests, 26 recovery tests with 1 skipped), root `pnpm typecheck` passed, and `pnpm test` passed (417 tests, 1 skipped).
- [x] Add authorized release metadata-edit and tag-aware deletion APIs; preserve immutable tag targets, handle duplicate-tag conflicts, and keep Git refs aligned with release rows. Focused release scenarios and the full suites passed; `pnpm check` passed (415 app tests, 27 recovery tests, 1 skipped), standalone `pnpm typecheck` passed, and `pnpm test` passed (442 tests, 1 skipped).
- [x] Add release edit/delete controls with accessible confirmation, loading, and validation states; cover conflicts, failed-then-successful edits, delete confirmation/cancel, and narrow viewports in the browser suite. The complete Chromium suite passed 25/25; `pnpm check` passed with lint, typecheck, production build, dependency audit, and application/recovery tests green.
- [ ] Exercise release edit/delete races against concurrent tag or release changes and confirm Git refs and database rows converge safely.
- [ ] Verify pull-request reviewer and approval controls recover from rejected, delayed, and stale responses without showing outdated approval state.
- [x] Verify release reads and mutations enforce repository visibility and write roles for anonymous users, members, and non-members; cover public anonymous reads, anonymous/outsider private-repository hiding, read/write member reads, anonymous and read-role mutation denial, outsider denial, and write-role release creation. The release API regression passed in isolation and in the full suites; `pnpm check` passed (414 app tests, 27 recovery tests, 1 skipped), standalone `pnpm typecheck` passed, and `pnpm test` passed (441 tests, 1 skipped).
- [x] Verify existing HTTP and SSH credentials immediately honor a repository visibility change across fetch and push operations; the regression covers an existing PAT and SSH key before/after changing a public repository to private. `pnpm check` passed (412 app tests, 26 recovery tests, 1 skipped), root `pnpm typecheck` passed, and `pnpm test` passed (438 tests, 1 skipped).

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
- [x] Exercise Git smart HTTP protocol-v2 negotiation, fetch behavior, and denied push behavior in integration tests.
- [x] Bound commit, compare, pull-request, and AI diff parsing/rendering to 8 MiB, 500 files, and 20,000 lines; show explicit limit errors and test oversized output without partial results.
- [x] Return consistent 400 responses for malformed JSON when creating personal access tokens or SSH keys, with route tests.
- [x] Authorize release-list API reads for public and read-role users; cover reader access and private-repository denial.
- [x] Relay Git CGI response bodies with downstream backpressure and verify large fetches with a slow HTTP client.
- [x] Verify Git CGI processes are stopped after client disconnects and report backend failures safely before and after headers.

- [x] Paginate repository branch listings in the server page and branch-list API so large repositories do not render or serialize every ref; test continuation and default-branch behavior (CI run 232 passed).
- [x] Replace unbounded branch arrays passed to repository code and compare pages with bounded searchable selectors; verify branches outside the initial page remain selectable without serializing every ref in server props. Full `pnpm check` and all 8 browser flows passed.
- [x] Replace the new pull request form's unbounded branch response with bounded, searchable base and head selectors; validate selected refs server-side. Full `pnpm check` and all 8 browser flows passed.
- [x] Replace the blame page's unbounded branch lookup with an exact branch existence query; verify an explicit branch URL falls back safely without loading the full branch list (14 focused tests and workspace typecheck passed).
- [x] Cursor-paginate pull-request build-log replay beyond the newest 200 events; verify older pages and reconnect merging remain ordered and duplicate-free.
- [x] Make PostgreSQL pool size and timeout settings validated and configurable per web or worker process; test defaults, invalid values, and connection bounds. CI passed on 2026-12-08.
- [x] Reject invalid worker concurrency settings before job claims; test zero, fractional, out-of-range values, setting-specific errors, and queued-work preservation (CI run 235 passed).
- [x] Validate malformed values for semantic-index file, chunk, and runtime budgets at worker startup; reject non-decimal integer syntax before job claims and preserve queued work.
- [x] Validate `FORGE_SSH_PORT` at startup as either disabled (`0`) or a valid TCP port; report invalid values before opening the listener (14 focused tests cover default, disabled, boundary ports, invalid syntax/ranges, and process startup failing before the web listener opens).
- [x] Close the SSH listener and terminate or drain active Git-over-SSH child processes during server shutdown; verify new sessions are rejected and existing sessions exit within the shutdown deadline (live SSH fetch interrupted during SIGTERM; 305 application tests and 20 recovery tests passed, 1 skipped).
- [x] Exercise webhook receiver timeouts and responses over 64 KiB; persist bounded failure diagnostics and verify retry/redelivery remains available (36 enterprise integration tests pass; timeout and 70 KiB response errors stay within 512 characters, and timeout redelivery succeeds after recovery).
- [x] Recheck session and private-repository read access on active SSE streams; close connections when membership or session access is revoked, with coverage for an open stream during member removal (rechecked each 15-second heartbeat; security e2e: 28 passed; `pnpm check`: 351 app tests and 20 recovery tests passed, 1 skipped; root `pnpm test`: 371 passed, 1 skipped).
- [x] Coalesce overlapping SSE authorization checks for identical session and channel keys without caching results; cap in-flight key tracking and test success, failure cleanup, and overflow behavior (focused tests 2/2; `pnpm check` passed with 353 app tests and 20 recovery tests, 1 skipped; root `pnpm typecheck` passed; root `pnpm test` passed with 373 tests, 1 skipped).
- [x] Publish organization membership changes over Redis and immediately close affected users' SSE streams on every replica; retain the 15-second database authorization recheck as a fail-closed fallback (focused SSE tests: 13 passed; security integration: 28 passed including cross-replica private-stream revocation; `pnpm check`: 355 app tests and 20 recovery tests passed, 1 skipped; root `pnpm typecheck` passed; root `pnpm test`: 375 passed, 1 skipped).
- [x] Failure-test SSE membership revocation while a replica has no Redis subscriber; verify a missed cross-replica invalidation falls back to the database heartbeat and closes the private stream within 15 seconds plus check time (security e2e: 28 passed; `pnpm check`: 355 app tests and 20 recovery tests passed, 1 skipped; root `pnpm typecheck` passed; root `pnpm test`: 375 passed, 1 skipped).
- [x] Verify webhook deletion racing an in-flight failure removes its delivery retry state and cannot recreate deleted hook or delivery rows; the receiver is held until deletion, then returns 500 (`e2e-new-features`: 22 passed; `pnpm check`: 353 app tests and 20 recovery tests passed, 3 app tests and 1 recovery test skipped; root `pnpm test`: 373 passed, 4 skipped).

## AI Review, Semantic Search & Previews (`packages/ai`, `packages/sandbox`)

- [x] Cancel semantic-index generation during graceful worker shutdown and propagate cancellation through provider admission and embedding fetches; verify the gate admits retry work, staging is removed before retry, and the prior public index survives. The recovery test passed, `pnpm check` passed (413 app tests, 27 recovery tests, 1 skipped), root `pnpm typecheck` passed, and `pnpm test` passed (440 tests, 1 skipped).
- [x] Reject malformed AI plan responses instead of silently substituting heuristic output; route-level integration covers truncated JSON and structurally invalid plans, confirms the plan job exposes fixed bounded retry diagnostics, and verifies both issues remain open with a safe retry message. `pnpm check` passed (412 app tests, 26 recovery tests with 1 skipped), `pnpm typecheck` passed, and root `pnpm test` passed (438 passed, 1 skipped).
- [x] Reject oversized and incomplete AI plan responses, unsafe generated paths, invalid branch names, and oversized list entries before a plan can be returned as ready; focused parser tests passed 8/8, `pnpm check` passed (lint, typecheck, build, audit, 399 app tests, 26 recovery tests with 1 skipped), root `pnpm typecheck` passed, and `pnpm test` passed (425 tests, 1 skipped).
- [x] Reject malformed or oversized AI review response payloads at the parser boundary with a bounded provider-safe error; focused tests cover malformed JSON, shape/enumeration errors, partial findings, finding-count limits, and response-size limits (10 passed). Full workspace `pnpm test` passed: 435 passed and 1 skipped across 65 web test files, including recovery; lint, typecheck, production build, and dependency audit passed in `pnpm check` before its duplicate application-test stage was stopped and rerun in the root suite.
- [x] Verify malformed AI review output through the PR worker: block the provider response, seed a prior AI finding and risk summary, then return a malformed finding. The job returns to `queued` with a fixed bounded error, while the existing finding and risk fields stay intact. Focused enterprise scenario passed; `pnpm check` passed (410 app tests, 26 recovery tests with 1 skipped), `pnpm typecheck` passed, and root `pnpm test` passed (436 passed, 1 skipped).
- [x] Supersede stale pull-request previews by serializing build completion with PR head changes; stale builds are recorded as exited with URL and expiry cleared, and their runtimes are stopped. A PostgreSQL row-lock race integration passed; `pnpm check` passed (412 app tests, 26 recovery tests with 1 skipped), `pnpm typecheck` passed, and root `pnpm test` passed (438 passed, 1 skipped).

- [x] Validate AI-selected scaffold paths against repository symlinks before writing; cover traversal and symlink cases.
- [x] Show actionable retry guidance when semantic indexing fails or is stale.
- [x] Verify provider changes cannot mix incompatible embedding dimensions or model versions.
- [x] Expose each branch index's indexed commit, provider, safe failure guidance, and retry state to repository readers.
- [x] Prevent an index worker with an outdated embedding provider/model from overwriting a newer ready index; test a two-worker race.
- [x] Show oversized pull-request guidance with exact local Git diff commands when shared limits prevent an autonomous review.
- [ ] Verify preview status and access behavior when a build expires while its pull-request page remains open; stale links should not expose an expired preview.

- [x] Verify semantic-index concurrency across two independent worker processes; correct the current single-worker fairness test name and prove other queues progress at the global cap (CI runs 234–235 passed).
- [x] Exercise Redis pull-request log fanout across two server processes; verify single local/remote delivery, client reconnect replay and duplicate-ID suppression, subscriber initialization retry, and repository authorization (cross-process Redis test, 298 application tests, 20 recovery tests, and all 9 browser tests passed).
- [x] Retry Redis SSE publisher/subscriber initialization after an outage on a capped exponential schedule; verify an idle replica recovers and delivers once without self-echo (302 application tests, 20 recovery tests with 1 skipped; `pnpm test`: 322 passed, 1 skipped).
- [x] Validate Redis SSE envelopes for allowed channel shapes and serialized frame size before cross-process delivery; reject malformed and oversized frames (two-process Redis test rejects malformed JSON, disallowed channels, and oversized messages; `pnpm check`: 302 app tests and 20 recovery tests passed, 1 skipped).
- [x] Bound SSE writes for slow clients and clean up stalled response streams; verify one slow reader cannot grow process memory without limit or block healthy clients (four focused tests; full `pnpm check` passed: 295 application tests, 20 recovery tests, 1 skipped).
- [x] Close Redis publisher/subscriber connections after worker drain; ensure shutdown waits for in-flight fanout initialization, is idempotent, and Redis-backed replicas exit after fanout shutdown (focused 4 tests; `pnpm check`: 299 application tests, 20 recovery tests with 1 skipped; `pnpm test`: 319 passed, 1 skipped).
- [x] Stop accepting HTTP requests at shutdown, await in-flight work, and force-close remaining connections at the 20-second deadline; verify normal requests finish and stalled responses are closed (`pnpm check`: 301 application tests, 20 recovery tests with 1 skipped; `pnpm test`: 321 passed, 1 skipped).
- [x] Limit authenticated SSE connections to five per user per server process, release quota on disconnect, and reject excess requests with retry guidance; verify five-tab behavior, per-user isolation, and slot reuse (full quality gate passed: 347 app tests, 20 recovery tests with 1 skipped; root tests: 367 passed, 1 skipped).
- [x] Share the five-stream-per-user SSE quota across replicas with Redis-backed leases; reject new streams safely while configured Redis is unavailable, close live streams that lose lease renewal, keep local per-process quotas when Redis is absent, and recover expired leases using Redis server time (two-server e2e verified global denial and slot reuse; 7 focused Redis/fanout tests passed; `pnpm check`: 351 application tests and 20 recovery tests passed, 1 skipped; root `pnpm test`: 371 passed, 1 skipped; `pnpm typecheck` passed).
- [x] Validate `FORGE_WEBHOOK_EGRESS` and `FORGE_WEBHOOK_PRIVATE_CIDRS` during web and worker startup; reject unknown policies, malformed CIDRs, out-of-range prefixes, missing allowlists, and oversized lists with actionable errors (17 focused cases; full quality gate and root tests passed).
- [x] Test webhook DNS answers containing mixed public/private addresses and IPv4-mapped IPv6 targets; verify each answer set is rejected before delivery when any address is disallowed, including compressed, expanded, and dotted mapped IPv6 forms (8 focused cases; full quality gate and root tests passed).
- [x] Verify webhook HTTP redirects are recorded as failed deliveries without following them to an unchecked destination (enterprise integration asserts a 302 failure and zero requests to the redirect target; 36 tests passed).
- [x] Serialize migration adoption and execution across concurrent web and worker processes with a database advisory lock; verify two competing startup processes, failure rollback, and retry. Full `pnpm check` passed (285 application tests; 20 recovery tests, 1 skipped).
- [x] Propagate optional cancellation signals through AI review, Q&A, and configured embedding requests; forward the Ask API request signal, abort upstream work on disconnect, and prevent cancellation from starting heuristic fallback. Targeted cancellation tests: 3 passed; `pnpm check`: 356 app tests passed, 3 skipped, and 20 recovery tests passed, 1 skipped; root `pnpm test`: 376 passed, 4 skipped.
- [x] Bound provider-bound indexing, review, Q&A, and plan calls with a FIFO per-worker gate (`FORGE_AI_PROVIDER_CONCURRENCY`, default 4, range 1–100); test concurrency, FIFO admission, failure release, and invalid startup settings. `pnpm check`: 359 app tests passed, 3 skipped, and 24 recovery tests passed; root `pnpm typecheck` passed; root `pnpm test`: 383 passed, 3 skipped.

## Reliability, Performance & Test Coverage

- [x] Stabilize the load-sensitive organization owner-protection integration test by stopping detached server descendants after their launcher exits; it completed in 60.1 seconds in the full root test run, and the complete app suite passed without a timeout.
- [x] Keep Redis SSE expiry-metric coverage deterministic under full-suite load; retain a live lease to keep the sorted-set key available for stale-lease observation, and verify the full quota unit file (6 passed) plus root `pnpm test` (415 passed, 1 skipped).
- [x] Verify star, watch, and fork navigation after the earlier intermittent route timeout; the full production Chromium suite passed 24/24, including the combined repository social-action flow.
- [x] Run the full browser suite to green after the isolated member-session, social-action, responsive-webhook, and live-log regressions; production Chromium passed 24/24, including the delayed file-finder RSC race.
- [x] Stop all detached test-server descendants even if the pnpm launcher has exited; the new process-group cleanup regression passed, and the Git-flow test file passed 19/19 with no leftover server.
- [x] Re-run the full root integration suite after fixing detached test-server cleanup; the Git-flow database started empty, all 19 Git-flow checks passed, and the root suite passed 416 tests with 1 skipped.

- [ ] Restart Redis while a signup rate-limit bucket is active and verify the documented limiter behavior does not accidentally reset the installation-wide abuse boundary.
- [x] Verify a server cannot admit SSE streams after its quota epoch is durable in Postgres but Redis initialization fails partway through recovery; retry startup without creating a second epoch. The real Postgres/Redis fault-injection regression confirms the recovery guard stays active, startup reuses the sole durable epoch, and reservations remain denied. `pnpm check` passed (419 application tests, 27 recovery tests, 1 skipped; lint, typecheck, build, and audit green), standalone `pnpm typecheck` passed, and `pnpm test` passed (446 passed, 1 skipped).
- [ ] Reduce the isolated Docker live-preview integration test runtime without weakening expiry, token isolation, egress blocking, or cleanup assertions; the full root suite currently spends about 185 seconds in that case.

- [x] Keep architecture and operations docs aligned with migrations, checks, and actual runtime behavior.
- [x] Keep global PR activity SSE ticks free of cross-repository identifiers; verify the payload stays contentless.
- [x] Run and document the paired database and Git-storage backup/restore recovery path in CI.
- [x] Test upgrades from the previous schema checkpoint (`0018_active_plan_intent_index`) against clean and populated databases.
- [x] Make the standard CI gate report recovery tests separately so backup regressions are easy to diagnose.
- [x] Stage large semantic-index rebuilds in bounded batches so workers do not need to retain every vector in memory.
- [x] Pin third-party GitHub Actions to verified full commit SHAs and document how maintainers update those pins.
- [x] Prevent Git-flow integration tests from escaping their fixture directory when repository bootstrap fails.
- [x] Add an automated test for a push racing with the final compare-and-swap branch deletion.
- [x] Keep unauthenticated readiness probes from exposing raw database errors; test sanitized failure and draining responses.
- [x] Parse persisted job queue names and payloads at the worker boundary instead of trusting database JSON casts; fail malformed jobs with observable diagnostics.
- [x] Validate database embedding rows before mapping them to Q&A chunks; return recoverable stale-index guidance for malformed records.
- [x] Pin sandbox build and preview containers to a verified multi-platform `node:22-alpine` digest; test the immutable image reference and document the reviewed update procedure (5 focused tests and workspace typecheck passed).
- [x] Pin PostgreSQL images in CI, the autonomous workflow, and Compose by a Docker Hub-verified multi-platform digest; validate the manifest and Compose configuration and document the update procedure.
- [x] Test provider failure after a committed staging batch preserves the prior public index and removes partial staged vectors.
- [x] Reconcile job-scoped staged vectors left behind when a worker is terminated and no retry runs.
- [x] Enforce a maximum embedding dimension and per-chunk byte limit before buffering provider vectors.
- [x] Verify a branch-tip change during staged promotion rolls back the swap and cleans only the superseded job’s staging rows.
- [x] Cap streamed embedding provider responses before JSON parsing; cancel oversized responses and cover the streaming limit.
- [x] Report bounded semantic-index batch progress without logging repository source text or embedding values.
- [x] Namespace Redis SSE, rate-limit, and lease keys by `FORGE_DEPLOYMENT_ID`; Redis-backed process tests confirm separate installations isolate signup limits, SSE channels, and leases (focused Redis suite: 14 passed).
- [x] Add low-cardinality Prometheus counters for Redis fanout initialization, SSE quota denial, lease-renewal failure, and expired lease recovery; expose `/metrics` to loopback or authenticated remote scrapers (focused Redis/metrics suite: 16 passed; workspace lint and typecheck passed).
- [x] Failure-test Redis lease data loss while SSE streams are active and at replica startup; persist deployment lease epochs in Postgres, block replacement admissions for one lease lifetime, and close streams that cannot renew (Redis quota suite: 4 passed, including live-loss and startup-recovery integration tests).
- [x] Stabilize the throttled large-pack Git clone integration test under full-suite load; the latest root `pnpm test` passed the Git-flow file 19/19, including the throttled large-pack clone (7.8 seconds), with 397 tests passed and 8 skipped overall.
- [x] Give the detached preview workspace keeper the same bounded 60-second Docker create window as the preview runtime and proxy; the focused Docker preview unit suite passed (6/6), workspace typecheck passed, and the full Git-flow integration suite passed (19/19) including the previously failing live preview.
- [x] Recheck auth integration behavior after the reported full-suite 500s; the complete `pnpm check` run (365 app tests passed) and root `pnpm test` run (389 passed, 8 skipped) both passed, including all 15 auth integration cases.
- [x] Isolate Redis-backed SSE integration runs with a unique deployment ID shared across replicas so durable epochs from prior test databases cannot quarantine a fresh test run (focused SSE quota e2e: 1 passed).
- [x] Recheck the previously observed Next development-server vendor-chunk and manifest disappearance; it was not reproduced in four consecutive full root test runs (407, 408, 408, and 408 passed with one skipped each) or the latest full `pnpm check` run (383 app tests, 25 recovery tests, 1 skipped).
- [x] Extend only the rebase, plan/scaffold, README/blame, and intent-to-PR lifecycle integration cases to five minutes after full-suite timeouts at 120 seconds; isolated enterprise coverage passed 36/36 and auth/issue lifecycle coverage passed 15/15.
- [x] Exercise SSE recovery through the fanout boundary while Redis is temporarily unreachable during an active recovery guard; real Redis preserves the guard TTL across simulated command loss, unavailable reservations remain fail-closed after service returns, and admission resumes only after expiry (`pnpm check`: 385 app tests, 25 recovery tests with 1 skipped; root typecheck passed; `pnpm test`: 410 passed, 1 skipped).
- [x] Validate deployment epoch initialization when two replicas start concurrently in a fresh deployment namespace; a PostgreSQL/Redis integration test confirms both starts share one durable epoch, the Redis marker matches, and no recovery quarantine is created (`pnpm check`: 383 app tests and 25 recovery tests passed, 1 skipped; root `pnpm test`: 408 passed, 1 skipped).
- [x] Reject Redis Cluster for multi-key SSE lease scripts and document the standalone Redis requirement; topology parser tests passed (3/3), cross-replica SSE quota integration passed, `pnpm check` passed with Redis enabled, and root `pnpm test` passed (407 tests, 1 skipped).
- [x] Bound legacy SSE lease discovery to 100 Redis SCAN pages and fail startup closed if the scan cannot finish within that budget; focused Redis quota tests passed (9/9), including early match, complete no-match scan, and page-budget exhaustion. `pnpm check` passed (418 application tests, 27 recovery tests, 1 skipped; lint, typecheck, build, and audit green), standalone `pnpm typecheck` passed, and `pnpm test` passed (445 passed, 1 skipped).
- [x] Stop a worker during an active leased review and verify recovery retries safely without duplicating user-visible side effects. The test holds the PR update after comments are committed, kills the worker, then confirms the replacement completes with one review comment set and terminal run history. `pnpm check` passed (420 application tests; 28 recovery passed, 1 skipped; lint, typecheck, build, audit green), standalone `pnpm typecheck` passed, and root `pnpm test` passed (448 passed, 1 skipped across 66 files).
- [x] Exhaust the configured web-server database pool and verify readiness degrades promptly while liveness and shutdown remain responsive. A live server with `FORGE_DB_POOL_MAX=1` returns sanitized 503 readiness within the 1-second connection timeout, keeps liveness at 200, stops accepting requests on SIGTERM, and exits after the held database lock is released; the stalled request either returns a sanitized 500 or its socket is closed during shutdown. The full `pnpm check` and root `pnpm test` both passed, including this scenario under concurrent-suite load.
- [ ] Preserve or explicitly document retry behavior for an in-flight internal hook when SIGTERM starts while it is waiting on a database lock; the pool health test shows shutdown can close that request's socket.
- [ ] Determine whether Next route-handler bundles create additional PostgreSQL pools beyond `FORGE_DB_POOL_MAX`; document or unify the aggregate connection budget across web server, routes, and workers, with production-mode coverage.
- [ ] Audit unauthenticated and private-repository API error responses for consistent status codes and no cross-repository existence leaks.
- [ ] Exercise webhook retry behavior across app restart and delivery deletion, including bounded error presentation and audit-event consistency.
- [ ] Verify account recovery and sign-in throttling remain consistent across multiple app replicas and Redis interruption.
- [x] Replace the large-pack throttling test proxy's custom chunk slicer with a backpressure-aware stream pipeline; the former intermittently truncated Git fetches, while the Git-flow suite passed 20/20 and root `pnpm test` passed (425 tests, 1 skipped).
- [x] Document the SSE recovery guard's 60-second drain window, deployment-scoped inspection keys, and risks of manual deletion; `pnpm check` passed (383 app tests, 25 recovery tests, 1 skipped) and root `pnpm test` passed (408 passed, 1 skipped).
- [x] Stress bounded cleanup with more malformed job rows than one claim batch while healthy work is queued; a focused test and the full recovery suite passed (25 passed, 1 skipped), verifying all 12 malformed rows reach terminal diagnostics while valid queued work is handled.
- [x] Validate every job payload at enqueue time as well as claim time; shared enqueue, branch deletion recovery, and semantic index rebuild producers all parse through the queue schema before writing. Contract tests cover all six payload schemas and reject malformed enqueue data before database access; `pnpm check` passed (lint, typecheck, build, audit, 60 app test files / 384 tests, and 25 recovery tests with 1 skipped).
- [x] Add process-local Prometheus counters for malformed persisted jobs (fixed queue and validation-stage labels) and expired job leases; include them in web `/metrics` and add an optional loopback-first `/metrics` listener for standalone workers. Unit and recovery integration tests verify unknown queues normalize to `unknown`, counters increment for malformed payloads, invalid attempt counters, and expired leases, and no identifiers or payload values appear. `pnpm check`: 389 app tests and 25 recovery tests passed (1 skipped); root typecheck passed; `pnpm test`: 414 passed (1 skipped).
- [x] Race two worker processes against malformed claim rows and assert one terminal diagnostic run per row; integration coverage runs 24 malformed rows across two standalone workers and verifies each reaches failed status with exactly one claim-row diagnostic, no running diagnostic, and no retained lock. Focused race test passed; `pnpm check` passed (389 application tests, 26 recovery tests, 1 skipped); `pnpm typecheck` passed; `pnpm test` passed (415 passed, 1 skipped).
- [x] Verify migrations and worker behavior when persisted queue counters approach the PostgreSQL int32 boundary during upgrade and recovery: upgrade a populated database from the previous checkpoint with a queued row at attempts `2147483646` / max `2147483647`, verify migration preserves it, then run the worker and verify it reaches the int32 limit and fails with one diagnostic instead of overflowing. Focused migration test passed; `pnpm check` passed (389 application tests, 26 recovery tests, 1 skipped); `pnpm typecheck` passed; `pnpm test` passed (415 passed, 1 skipped).

- [x] Allow cold server-backed integration scenarios to finish without masking assertions: raise only the enterprise queue/search/comment cases' observed timeout budgets, give Docker runtime/proxy creation 60 seconds, and keep both isolation-test tokens valid through sequential Docker setup (`e2e-enterprise`: 36/36; `e2e-git-flow`: 19/19 with live preview; seed: 6/6; preview security: 1/1; `pnpm check`: lint/typecheck/build/audit passed, 365 app tests passed with 7 skipped, 24 recovery tests passed with 1 skipped; `pnpm test`: 389 passed with 8 skipped; standalone `pnpm typecheck` passed).
- [x] Reduce cold App Router integration-suite runtime and fixture coupling so the full root gate completes reliably without increasing unrelated test budgets; `pnpm check` completed with all gates green (372 app tests passed, 7 skipped; 25 recovery tests passed, 1 skipped), and root `pnpm test` completed in 15m29s (397 passed, 8 skipped).

- [x] Runtime-validate claimed job rows and terminalize malformed attempt counters in bounded batches before claim increments; preserve the queue row and write a diagnostic job run (fault integration test covers negative/zero counters and int32 overflow).
- [x] Add a worker fault test for invalid persisted attempt counters and verify malformed rows are diagnosed and safely returned to a terminal state (focused recovery test: 1 passed).
- [x] Set total file, chunk, and runtime budgets for semantic indexing so oversized repositories fail predictably without starving other jobs.
- [x] Keep semantic-index recovery fixtures valid with seven-digit runner PIDs, align repository paths with generated slugs, and let intentionally blocked provider requests outlive their test orchestration window (`pnpm test:recovery`: 20 passed, 1 skipped; full quality gates passed).

## Completed foundation (historical)

- [x] Monorepo foundation, typed Git plumbing, native HTTP/SSH Git transport, repository hooks, and database-backed ref synchronization.
- [x] Repository explorer, command palette, pull requests, issues, settings, semantic search, and code Q&A.
- [x] AI review, embeddings, issue planning, intent scaffolding, and isolated PR build/preview workflows.
- [x] Branch comparisons, commit history, stars, watches, forks, webhooks, audit events, and two-factor authentication.
- [x] Unit/integration suites, browser workflows, backup/recovery coverage, contributor documentation, and quality gates.
