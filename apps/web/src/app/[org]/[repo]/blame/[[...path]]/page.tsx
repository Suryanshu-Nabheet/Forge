// /[org]/[repo]/blame/[[...path]] — per-line file authorship (git blame).

import { findVisibleRepo } from "@/server/authz";
import { listBranchesDb } from "@/server/api";
import { repoGitDir, blameFile, revParse, isBinary, type BlameLine } from "@forge/git";
import Link from "next/link";

export const dynamic = "force-dynamic";

interface PageProps {
  params: Promise<{ org: string; repo: string; path?: string[] }>;
  searchParams: Promise<{ ref?: string }>;
}

export default async function BlamePage({ params, searchParams }: PageProps) {
  const { org, repo, path } = await params;
  const { ref: branchParam } = await searchParams;
  const filePath = (path ?? []).join("/");

  const info = await findVisibleRepo(org, repo);
  if (!info) return <div className="text-[var(--text-dim)]">not found</div>;

  const branches = await listBranchesDb(info.repoId);
  const branch = branchParam && branches.includes(branchParam) ? branchParam : info.defaultBranch;
  const gitDir = repoGitDir(org, repo);
  const sha = await revParse(gitDir, branch);
  if (!sha || !filePath) {
    return <div className="text-[var(--text-dim)] text-[13px]">Nothing to blame — pick a file first.</div>;
  }

  // Refuse binaries and oversized blobs.
  const blobSha = await revParse(gitDir, `${sha}:${filePath}`);
  if (!blobSha) return <div className="text-[var(--text-dim)] text-[13px]">File not found: {filePath}</div>;
  if (await isBinary(gitDir, blobSha)) {
    return <div className="text-[var(--text-dim)] text-[13px]">Binary files cannot be blamed.</div>;
  }

  const lines = await blameFile(gitDir, sha, filePath);
  if (lines === null) {
    return <div className="text-[var(--text-dim)] text-[13px]">Blame unavailable (file too large).</div>;
  }

  // Group consecutive same-commit runs for the gutter.
  const runs: Array<Array<(typeof lines)[number]>> = [];
  for (const line of lines) {
    const last = runs[runs.length - 1];
    const first = last?.[0];
    if (last && first?.sha === line.sha && first.authorName === line.authorName) {
      last.push(line);
    } else {
      runs.push([line]);
    }
  }

  return (
    <div>
      <div className="flex items-baseline gap-3 mb-3 flex-wrap">
        <h1 className="text-lg font-semibold">Blame</h1>
        <span className="mono text-[13px] text-[var(--accent)]">{filePath}</span>
        <span className="text-xs text-[var(--text-faint)] mono">@ {branch}</span>
        <span className="flex-1" />
        <Link href={`/${org}/${repo}?ref=${encodeURIComponent(branch)}&path=${encodeURIComponent(filePath)}`}
          className="text-xs text-[var(--text-dim)] hover:text-[var(--text)]">← code</Link>
      </div>

      <div className="card overflow-hidden">
        <table className="w-full text-[12.5px] mono" style={{ borderCollapse: "collapse" }}>
          <tbody>
            {runs.map((run) => (
              <BlameRun key={run[0]!.lineNumber} org={org} repo={repo} lines={run} />
            ))}
          </tbody>
        </table>
      </div>
      <div className="mt-2 text-xs text-[var(--text-faint)]">{lines.length} lines</div>
    </div>
  );
}

function BlameRun({ org, repo, lines }: {
  org: string; repo: string;
  lines: BlameLine[];
}) {
  return (
    <>
      {lines.map((line, index) => (
        <tr key={line.lineNumber}>
          {index === 0 && (
            <td rowSpan={lines.length} className="align-top border-r px-3 py-0.5 whitespace-nowrap w-56 text-[var(--text-faint)]">
              <Link href={`/${org}/${repo}/commits/${line.sha}`} className="text-[var(--accent)] hover:underline">
                {line.sha.slice(0, 7)}
              </Link>{" "}
              {line.authorName} {timeAgo(line.authoredAt)}
            </td>
          )}
          <td className="px-2 text-right text-[var(--text-faint)] select-none w-10 border-r">{line.lineNumber}</td>
          <td className="px-3 whitespace-pre-wrap break-all">{line.content}</td>
        </tr>
      ))}
    </>
  );
}

function timeAgo(iso: string): string {
  const s = Math.max(1, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  if (s < 86400 * 365) return `${Math.floor(s / 86400)}d`;
  return `${Math.floor(s / 86400 / 365)}y`;
}
