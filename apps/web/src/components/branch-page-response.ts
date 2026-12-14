export interface BranchPageResponse {
  branches: string[];
  nextCursor: string | null;
}

const BRANCH_PAGE_SIZE = 50;

export function parseBranchPageResponse(value: unknown): BranchPageResponse | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const page = value as Record<string, unknown>;
  if (!Array.isArray(page.branches) || page.branches.length > BRANCH_PAGE_SIZE) return null;
  if (!page.branches.every((branch): branch is string => typeof branch === "string" && branch.length > 0)) return null;
  if (new Set(page.branches).size !== page.branches.length) return null;
  if (page.nextCursor !== null && (typeof page.nextCursor !== "string" || page.nextCursor.length === 0)) return null;

  return { branches: page.branches, nextCursor: page.nextCursor };
}
