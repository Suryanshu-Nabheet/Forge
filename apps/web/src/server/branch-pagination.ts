import { and, asc, desc, eq, gt, ilike, lt } from "drizzle-orm";
import { branches, db } from "@forge/db";

export const BRANCH_PAGE_SIZE = 50;
const MAX_BRANCH_PAGE_SIZE = 100;
const MAX_CURSOR_LENGTH = 4096;
const MAX_BRANCH_NAME_BYTES = 1024;
const MAX_BRANCH_SEARCH_BYTES = 256;

export interface BranchPageCursor {
  direction: "after" | "before";
  name: string;
}

export interface BranchPage {
  branches: Array<{
    name: string;
    commitSha: string;
    isDefault: boolean;
    updatedAt: Date;
  }>;
  nextCursor: string | null;
  previousCursor: string | null;
}

export class InvalidBranchCursorError extends Error {
  constructor() {
    super("Invalid branch cursor");
    this.name = "InvalidBranchCursorError";
  }
}

export function encodeBranchCursor(cursor: BranchPageCursor): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

export function parseBranchCursor(value: string | null | undefined): BranchPageCursor | undefined {
  if (value === undefined || value === null) return undefined;
  if (!value || value.length > MAX_CURSOR_LENGTH || !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new InvalidBranchCursorError();
  }

  const bytes = Buffer.from(value, "base64url");
  if (bytes.toString("base64url") !== value) throw new InvalidBranchCursorError();

  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new InvalidBranchCursorError();
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new InvalidBranchCursorError();

  const fields = parsed as Record<string, unknown>;
  if (Object.keys(fields).length !== 2
    || (fields.direction !== "after" && fields.direction !== "before")
    || typeof fields.name !== "string"
    || Buffer.byteLength(fields.name, "utf8") > MAX_BRANCH_NAME_BYTES
    || (fields.direction === "before" && fields.name.length === 0)) {
    throw new InvalidBranchCursorError();
  }
  return { direction: fields.direction, name: fields.name };
}

export function parseBranchPageSize(value: string | null | undefined): number | null {
  if (value === undefined || value === null) return BRANCH_PAGE_SIZE;
  if (!/^\d+$/.test(value)) return null;
  const limit = Number(value);
  return Number.isSafeInteger(limit) && limit >= 1 && limit <= MAX_BRANCH_PAGE_SIZE ? limit : null;
}

export function parseBranchSearchQuery(value: string | null | undefined): string | null {
  if (value === undefined || value === null) return "";
  const query = value.trim();
  if (Buffer.byteLength(query, "utf8") > MAX_BRANCH_SEARCH_BYTES) return null;
  return query;
}

function branchSearchCondition(query: string) {
  if (!query) return undefined;
  const escaped = query.replace(/[\\%_]/g, "\\$&");
  return ilike(branches.name, `%${escaped}%`);
}

export async function listBranchesPage(
  repoId: number,
  cursorValue?: string | null,
  limit = BRANCH_PAGE_SIZE,
  searchQuery = "",
): Promise<BranchPage> {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_BRANCH_PAGE_SIZE) {
    throw new RangeError(`Branch page size must be between 1 and ${MAX_BRANCH_PAGE_SIZE}`);
  }

  const cursor = parseBranchCursor(cursorValue);
  const selectColumns = {
    name: branches.name,
    commitSha: branches.commitSha,
    isDefault: branches.isDefault,
    updatedAt: branches.updatedAt,
  };
  const search = branchSearchCondition(searchQuery);

  const firstPage = async (): Promise<BranchPage> => {
    const defaults = await db.select(selectColumns)
      .from(branches)
      .where(and(eq(branches.repoId, repoId), eq(branches.isDefault, true), search))
      .orderBy(asc(branches.name))
      .limit(1);
    const slots = Math.max(0, limit - defaults.length);
    const rows = await db.select(selectColumns)
      .from(branches)
      .where(and(eq(branches.repoId, repoId), eq(branches.isDefault, false), search))
      .orderBy(asc(branches.name))
      .limit(slots + 1);
    const visible = rows.slice(0, slots);
    const nextCursor = rows.length > slots
      ? encodeBranchCursor({ direction: "after", name: visible[visible.length - 1]?.name ?? "" })
      : null;
    return {
      branches: [...defaults, ...visible],
      nextCursor,
      previousCursor: null,
    };
  };

  if (!cursor) return firstPage();

  const comparison = cursor.direction === "after"
    ? gt(branches.name, cursor.name)
    : lt(branches.name, cursor.name);
  const rows = await db.select(selectColumns)
    .from(branches)
    .where(and(eq(branches.repoId, repoId), eq(branches.isDefault, false), comparison, search))
    .orderBy(cursor.direction === "after" ? asc(branches.name) : desc(branches.name))
    .limit(limit + 1);

  if (cursor.direction === "before" && rows.length <= limit) return firstPage();

  if (cursor.direction === "before") {
    const visible = rows.slice(0, limit).reverse();
    return {
      branches: visible,
      nextCursor: visible.length
        ? encodeBranchCursor({ direction: "after", name: visible[visible.length - 1]!.name })
        : null,
      previousCursor: visible.length
        ? encodeBranchCursor({ direction: "before", name: visible[0]!.name })
        : null,
    };
  }

  const visible = rows.slice(0, limit);
  return {
    branches: visible,
    nextCursor: rows.length > limit && visible.length
      ? encodeBranchCursor({ direction: "after", name: visible[visible.length - 1]!.name })
      : null,
    previousCursor: visible.length
      ? encodeBranchCursor({ direction: "before", name: visible[0]!.name })
      : cursor.name
        ? encodeBranchCursor({ direction: "before", name: cursor.name })
        : null,
  };
}
