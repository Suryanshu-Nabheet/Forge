# Repository working rules

## Start of every run

1. Read `TASKS.md` and `ARCHITECTURE.md`, then inspect `git log -n 10` and `git status` before editing.
2. Count unchecked tasks in `TASKS.md`. If there are fewer than 8, audit `apps/web` and `packages/*` for UI/UX polish, keyboard support, loading and error states, dead code, type-safety gaps, and README features that are missing or incomplete. Add 8–12 specific, testable tasks before changing product code.
3. Keep each change focused and reviewable, generally under 400 changed lines excluding generated migrations and lockfiles. Split unrelated work into separate commits.

## Quality and task tracking

- Add or update tests for behavior changes. Do not claim a behavior is verified unless its relevant checks ran successfully.
- Before finishing, run `pnpm check`, `pnpm typecheck`, and `pnpm test`. If `apps/web` UI changes, also run `pnpm build` and `pnpm test:browser`.
- Mark completed backlog items `[x]` only after implementation and verification. Add concrete follow-up tasks discovered during work.
- Keep documentation consistent with the checked-in code and the commands contributors can run.

## GitHub automation

- Never expose write-capable secrets or tokens to code from a pull request.
- Agent pull requests may request GitHub auto-merge only after required checks succeed and the `agent-automerge` label is present. The workflow must use GitHub's normal branch protection and required-review rules; never bypass them.
- Do not create a workflow that generates commits or opens an unbounded sequence of work without a human-reviewed change.
