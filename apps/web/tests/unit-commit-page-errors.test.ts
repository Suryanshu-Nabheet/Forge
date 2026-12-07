import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findVisibleRepo: vi.fn(),
  listBranchesDb: vi.fn(),
  repoGitDir: vi.fn(),
  commitInfo: vi.fn(),
  diffCommit: vi.fn(),
  commitStats: vi.fn(),
  revParse: vi.fn(),
  diffRevs: vi.fn(),
  revListCommits: vi.fn(),
  isAncestor: vi.fn(),
}));

vi.mock("@/server/authz", () => ({ findVisibleRepo: mocks.findVisibleRepo }));
vi.mock("@/server/api", () => ({ listBranchesDb: mocks.listBranchesDb }));
vi.mock("@forge/git", () => ({
  repoGitDir: mocks.repoGitDir,
  commitInfo: mocks.commitInfo,
  diffCommit: mocks.diffCommit,
  commitStats: mocks.commitStats,
  revParse: mocks.revParse,
  diffRevs: mocks.diffRevs,
  revListCommits: mocks.revListCommits,
  isAncestor: mocks.isAncestor,
}));

const params = Promise.resolve({ org: "acme", repo: "widget" });
const sha = "a".repeat(40);

describe("repository commit pages", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.findVisibleRepo.mockResolvedValue({ repoId: 1, defaultBranch: "main" });
    mocks.listBranchesDb.mockResolvedValue(["main", "feature"]);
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
});
