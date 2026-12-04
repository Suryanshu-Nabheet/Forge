// GET /api/[org]/[repo]/files?q=...&ref=main — search tracked files and folders.
// Results are read-gated and capped so large repositories remain responsive.

import { NextResponse } from "next/server";
import { findVisibleRepo } from "@/server/authz";
import { listBranchesDb } from "@/server/api";
import { repoGitDir, revParse, searchTreePaths } from "@forge/git";

const MAX_QUERY_LENGTH = 100;
const MAX_RESULTS = 50;

export async function GET(req: Request, { params }: { params: Promise<{ org: string; repo: string }> }) {
  const { org, repo } = await params;
  const info = await findVisibleRepo(org, repo);
  if (!info) return NextResponse.json({ error: "repo not found" }, { status: 404 });

  const url = new URL(req.url);
  const query = url.searchParams.get("q")?.trim() ?? "";
  if (query.length > MAX_QUERY_LENGTH) {
    return NextResponse.json({ error: `query too long (max ${MAX_QUERY_LENGTH})` }, { status: 400 });
  }
  if (!query) return NextResponse.json({ paths: [], directories: [], truncated: false, ref: info.defaultBranch });

  const branches = await listBranchesDb(info.repoId);
  const requestedRef = url.searchParams.get("ref");
  const branch = requestedRef && branches.includes(requestedRef) ? requestedRef : info.defaultBranch;
  const gitDir = repoGitDir(org, repo);
  const sha = await revParse(gitDir, branch);
  if (!sha) return NextResponse.json({ paths: [], directories: [], truncated: false, ref: branch });

  try {
    const results = await searchTreePaths(gitDir, sha, query, MAX_RESULTS);
    return NextResponse.json({ ...results, ref: branch });
  } catch {
    return NextResponse.json({ error: "Could not search this repository's files." }, { status: 500 });
  }
}
