import { DIFF_LIMITS, type DiffTooLargeReason } from "@forge/git";

const REASON_COPY: Record<DiffTooLargeReason, string> = {
  output: `Git produced more than ${(DIFF_LIMITS.outputBytes / (1024 * 1024)).toFixed(0)} MiB of diff output.`,
  files: `The change includes more than ${DIFF_LIMITS.files.toLocaleString()} files.`,
  lines: `The diff includes more than ${DIFF_LIMITS.lines.toLocaleString()} changed or context lines.`,
};

export function DiffLimitNotice({
  reason,
  localInspection,
}: {
  reason: DiffTooLargeReason;
  localInspection?: { baseSha: string; headSha: string };
}) {
  const diffCommand = localInspection ? `git diff ${localInspection.baseSha}...${localInspection.headSha}` : null;
  return (
    <div role="status" className="card p-4 text-[13px] text-[var(--text-dim)]">
      <p className="font-medium text-[var(--text)]">Diff is too large to display.</p>
      <p className="mt-1">{REASON_COPY[reason]} No partial diff is shown.</p>
      {localInspection ? (
        <div className="mt-2 space-y-2">
          <p>The autonomous reviewer uses the same limits and could not process this pull request. From a local clone, inspect its exact changes with:</p>
          <pre className="overflow-x-auto rounded border border-[var(--border-strong)] p-2 text-xs"><code>{`git diff --stat ${localInspection.baseSha}...${localInspection.headSha}\n${diffCommand}`}</code></pre>
          <p>Split the change into smaller pull requests to run an in-app review.</p>
        </div>
      ) : (
        <p className="mt-1">Clone the repository and inspect this revision with Git.</p>
      )}
    </div>
  );
}
