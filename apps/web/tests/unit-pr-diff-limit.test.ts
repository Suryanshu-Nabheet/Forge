import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React from "react";
import { DiffTooLargeError } from "@forge/git";

const mocks = vi.hoisted(() => {
  const reviewersQuery = { from: vi.fn(), innerJoin: vi.fn(), where: vi.fn() };
  return {
    findVisibleRepo: vi.fn(),
    getPr: vi.fn(),
    prDiff: vi.fn(),
    prComments: vi.fn(),
    prPreviews: vi.fn(),
    prJobEventPage: vi.fn(),
    listApprovals: vi.fn(),
    repoGitDir: vi.fn(),
    isMergeable: vi.fn(),
    dbSelect: vi.fn(),
    reviewersQuery,
  };
});

vi.mock("@/server/authz", () => ({ findVisibleRepo: mocks.findVisibleRepo }));
vi.mock("@/server/api", () => ({
  getPr: mocks.getPr,
  prDiff: mocks.prDiff,
  prComments: mocks.prComments,
  prPreviews: mocks.prPreviews,
  prJobEventPage: mocks.prJobEventPage,
  listApprovals: mocks.listApprovals,
}));
vi.mock("@forge/db", () => ({
  db: { select: mocks.dbSelect },
  users: { handle: "handle" },
  prReviewRequests: { source: "source", userId: "userId", prId: "prId" },
}));
vi.mock("drizzle-orm", () => ({ eq: vi.fn(() => ({})) }));
vi.mock("@forge/git", async (importOriginal) => ({
  ...await importOriginal<typeof import("@forge/git")>(),
  repoGitDir: mocks.repoGitDir,
  isMergeable: mocks.isMergeable,
}));
vi.mock("@/components/risk", () => ({ prRiskColor: vi.fn(), riskLabel: vi.fn() }));
vi.mock("@/components/PrActions", () => ({ PrActions: () => null }));
vi.mock("@/components/PrStatusBadge", () => ({ PrStatusBadge: () => null }));
vi.mock("@/components/Markdown", () => ({ Markdown: () => null }));
vi.mock("@/components/LiveLogs", () => ({ LiveLogs: () => null }));
vi.mock("@/components/DiffCommentBox", () => ({ DiffCommentBox: () => null, ThreadResolveButton: () => null }));

describe("pull request diff limits", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubGlobal("React", React);
    mocks.findVisibleRepo.mockResolvedValue({ repoId: 1 });
    mocks.getPr.mockResolvedValue({
      id: 10,
      number: 4,
      title: "Large change",
      status: "closed",
      updatedAt: new Date("2026-01-01T00:00:00.000Z"),
      baseSha: "a".repeat(40),
      headSha: "b".repeat(40),
      headBranch: "feature",
      baseBranch: "main",
      riskScore: null,
      riskSummary: null,
      reviewMode: null,
      description: null,
    });
    mocks.prComments.mockResolvedValue([]);
    mocks.prPreviews.mockResolvedValue([]);
    mocks.prJobEventPage.mockResolvedValue({ events: [], hasMore: false, before: null });
    mocks.listApprovals.mockResolvedValue([]);
    mocks.repoGitDir.mockReturnValue("/tmp/acme/widget.git");
    mocks.reviewersQuery.from.mockReturnValue(mocks.reviewersQuery);
    mocks.reviewersQuery.innerJoin.mockReturnValue(mocks.reviewersQuery);
    mocks.reviewersQuery.where.mockResolvedValue([]);
    mocks.dbSelect.mockReturnValue(mocks.reviewersQuery);
  });

  afterEach(() => vi.unstubAllGlobals());

  it("shows a distinct limit state and avoids rendering zero totals", async () => {
    mocks.prDiff.mockRejectedValue(new DiffTooLargeError("lines"));
    const PrPage = (await import("../src/app/[org]/[repo]/pulls/[number]/page")).default;

    const html = renderToStaticMarkup(await PrPage({ params: Promise.resolve({ org: "acme", repo: "widget", number: "4" }) }));
    expect(html).toContain("Diff is too large to display.");
    expect(html).toContain("diff exceeds display limits");
    expect(html).toContain("The autonomous reviewer uses the same limits and could not process this pull request.");
    expect(html).toContain(`git diff --stat ${"a".repeat(40)}...${"b".repeat(40)}`);
    expect(html).toContain(`git diff ${"a".repeat(40)}...${"b".repeat(40)}`);
    expect(html).toContain("Split the change into smaller pull requests to run an in-app review.");
    expect(html).not.toContain("No file changes.");
    expect(html).not.toContain("0+ 0−");
  });

  it("lets other Git errors reach the route error boundary", async () => {
    mocks.prDiff.mockRejectedValue(new Error("git diff failed"));
    const PrPage = (await import("../src/app/[org]/[repo]/pulls/[number]/page")).default;

    await expect(PrPage({ params: Promise.resolve({ org: "acme", repo: "widget", number: "4" }) }))
      .rejects.toThrow("git diff failed");
  });
});
