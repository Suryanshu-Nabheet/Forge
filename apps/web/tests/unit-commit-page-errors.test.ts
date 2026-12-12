import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { DiffTooLargeError } from "@forge/git";

const mocks = vi.hoisted(() => ({
  findVisibleRepo: vi.fn(),
  branchExistsDb: vi.fn(),
  countBranchesDb: vi.fn(),
  listBranchesPage: vi.fn(),
  listBranchesDb: vi.fn(),
  repoGitDir: vi.fn(),
  commitInfo: vi.fn(),
  diffCommit: vi.fn(),
  commitStats: vi.fn(),
  revParse: vi.fn(),
  diffRevs: vi.fn(),
  revListCommits: vi.fn(),
  isAncestor: vi.fn(),
  blameFile: vi.fn(),
  isBinary: vi.fn(),
  routerPush: vi.fn(),
}));

vi.mock("@/server/authz", () => ({ findVisibleRepo: mocks.findVisibleRepo }));
vi.mock("@/server/api", () => ({ branchExistsDb: mocks.branchExistsDb, countBranchesDb: mocks.countBranchesDb, listBranchesDb: mocks.listBranchesDb }));
vi.mock("@/server/branch-pagination", () => ({ listBranchesPage: mocks.listBranchesPage }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: mocks.routerPush }) }));
vi.mock("@forge/git", async (importOriginal) => ({
  ...await importOriginal<typeof import("@forge/git")>(),
  repoGitDir: mocks.repoGitDir,
  commitInfo: mocks.commitInfo,
  diffCommit: mocks.diffCommit,
  commitStats: mocks.commitStats,
  revParse: mocks.revParse,
  diffRevs: mocks.diffRevs,
  revListCommits: mocks.revListCommits,
  isAncestor: mocks.isAncestor,
  blameFile: mocks.blameFile,
  isBinary: mocks.isBinary,
}));

const params = Promise.resolve({ org: "acme", repo: "widget" });
const sha = "a".repeat(40);

describe("repository commit pages", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubGlobal("React", React);
    mocks.findVisibleRepo.mockResolvedValue({ repoId: 1, defaultBranch: "main" });
    mocks.branchExistsDb.mockResolvedValue(true);
    mocks.countBranchesDb.mockResolvedValue(2);
    mocks.listBranchesDb.mockResolvedValue(["main", "feature"]);
    mocks.listBranchesPage.mockResolvedValue({ branches: [
      { name: "main", commitSha: sha, isDefault: true, updatedAt: new Date() },
      { name: "feature", commitSha: sha, isDefault: false, updatedAt: new Date() },
    ] });
    mocks.repoGitDir.mockReturnValue("/tmp/acme/widget.git");
    mocks.commitInfo.mockResolvedValue({
      sha,
      message: "Add a widget",
      authorName: "Ada",
      authorEmail: "ada@example.test",
      authoredAt: "2026-01-01T00:00:00.000Z",
      committedAt: "2026-01-01T00:00:00.000Z",
      parentShas: [],
    });
    mocks.commitStats.mockResolvedValue({ additions: 1, deletions: 0 });
    mocks.revParse.mockImplementation(async (_gitDir: string, ref: string) => ref === "main" ? sha : "b".repeat(40));
    mocks.diffCommit.mockResolvedValue([]);
    mocks.diffRevs.mockResolvedValue([]);
    mocks.revListCommits.mockResolvedValue([]);
    mocks.isAncestor.mockResolvedValue(true);
  });

  afterEach(() => vi.unstubAllGlobals());

  it("lets commit diff failures reach the repository error boundary", async () => {
    mocks.diffCommit.mockRejectedValue(new Error("git diff failed"));
    const CommitPage = (await import("../src/app/[org]/[repo]/commits/[sha]/page")).default;

    await expect(CommitPage({ params: Promise.resolve({ ...await params, sha }) }))
      .rejects.toThrow("git diff failed");
  });

  it("lets compare diff failures reach the repository error boundary", async () => {
    mocks.diffRevs.mockRejectedValue(new Error("git compare failed"));
    const ComparePage = (await import("../src/app/[org]/[repo]/compare/page")).default;

    await expect(ComparePage({ params, searchParams: Promise.resolve({ base: "main", head: "feature" }) }))
      .rejects.toThrow("git compare failed");
  });

  it("lets compare commit-list failures reach the repository error boundary", async () => {
    mocks.revListCommits.mockRejectedValue(new Error("git history failed"));
    const ComparePage = (await import("../src/app/[org]/[repo]/compare/page")).default;

    await expect(ComparePage({ params, searchParams: Promise.resolve({ base: "main", head: "feature" }) }))
      .rejects.toThrow("git history failed");
  });

  it("shows an explicit commit diff limit state without fallback stats", async () => {
    mocks.diffCommit.mockRejectedValue(new DiffTooLargeError("output"));
    const CommitPage = (await import("../src/app/[org]/[repo]/commits/[sha]/page")).default;

    const html = renderToStaticMarkup(await CommitPage({ params: Promise.resolve({ ...await params, sha }) }));
    expect(html).toContain("Diff is too large to display.");
    expect(html).toContain("diff exceeds display limits");
    expect(html).not.toContain("This commit has no file changes.");
    expect(mocks.commitStats).not.toHaveBeenCalled();
  });

  it("shows an explicit compare diff limit state without empty change totals", async () => {
    mocks.diffRevs.mockRejectedValue(new DiffTooLargeError("files"));
    const ComparePage = (await import("../src/app/[org]/[repo]/compare/page")).default;

    const html = renderToStaticMarkup(await ComparePage({
      params,
      searchParams: Promise.resolve({ base: "main", head: "feature" }),
    }));
    expect(html).toContain("Diff is too large to display.");
    expect(html).not.toContain("No file changes.");
    expect(html).not.toContain(">+0</span>");
  });

  it("renders the binary-file state on a commit page", async () => {
    mocks.diffCommit.mockResolvedValue([{
      path: "asset.bin",
      oldPath: null,
      newPath: "asset.bin",
      status: "added",
      additions: 0,
      deletions: 0,
      isBinary: true,
      hunks: [],
    }]);
    const CommitPage = (await import("../src/app/[org]/[repo]/commits/[sha]/page")).default;

    const html = renderToStaticMarkup(await CommitPage({ params: Promise.resolve({ ...await params, sha }) }));
    expect(html).toContain("asset.bin");
    expect(html).toContain("Binary file");
  });

  it("shows why binary files cannot be blamed", async () => {
    mocks.isBinary.mockResolvedValue(true);
    const BlamePage = (await import("../src/app/[org]/[repo]/blame/[[...path]]/page")).default;

    const html = renderToStaticMarkup(await BlamePage({
      params: Promise.resolve({ ...await params, path: ["asset.bin"] }),
      searchParams: Promise.resolve({ ref: "main" }),
    }));
    expect(html).toContain("Binary files cannot be blamed.");
    expect(mocks.blameFile).not.toHaveBeenCalled();
  });

  it("checks an explicit blame branch without loading the repository branch list", async () => {
    mocks.branchExistsDb.mockResolvedValue(false);
    mocks.isBinary.mockResolvedValue(true);
    const BlamePage = (await import("../src/app/[org]/[repo]/blame/[[...path]]/page")).default;

    const html = renderToStaticMarkup(await BlamePage({
      params: Promise.resolve({ ...await params, path: ["asset.bin"] }),
      searchParams: Promise.resolve({ ref: "deleted-branch" }),
    }));
    expect(html).toContain("Binary files cannot be blamed.");
    expect(mocks.branchExistsDb).toHaveBeenCalledWith(1, "deleted-branch");
    expect(mocks.listBranchesDb).not.toHaveBeenCalled();
  });

  it("shows the display limit when blame output is too large", async () => {
    mocks.blameFile.mockResolvedValue(null);
    const BlamePage = (await import("../src/app/[org]/[repo]/blame/[[...path]]/page")).default;

    const html = renderToStaticMarkup(await BlamePage({
      params: Promise.resolve({ ...await params, path: ["large.txt"] }),
      searchParams: Promise.resolve({ ref: "main" }),
    }));
    expect(html).toContain("Blame unavailable (file too large).");
  });
});
