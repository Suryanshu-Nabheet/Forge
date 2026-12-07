import { DIFF_LIMITS, type DiffTooLargeReason } from "@forge/git";

const REASON_COPY: Record<DiffTooLargeReason, string> = {
  output: `Git produced more than ${(DIFF_LIMITS.outputBytes / (1024 * 1024)).toFixed(0)} MiB of diff output.`,
  files: `The change includes more than ${DIFF_LIMITS.files.toLocaleString()} files.`,
  lines: `The diff includes more than ${DIFF_LIMITS.lines.toLocaleString()} changed or context lines.`,
};

export function DiffLimitNotice({ reason }: { reason: DiffTooLargeReason }) {
  return (
    <div role="status" className="card p-4 text-[13px] text-[var(--text-dim)]">
      <p className="font-medium text-[var(--text)]">Diff is too large to display.</p>
      <p className="mt-1">{REASON_COPY[reason]} No partial diff is shown. Clone the repository and inspect this revision with Git.</p>
    </div>
  );
}
