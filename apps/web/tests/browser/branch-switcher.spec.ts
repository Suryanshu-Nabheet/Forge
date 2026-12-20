import { randomBytes } from "node:crypto";
import pg from "pg";
import { expect, test } from "@playwright/test";
import { browserDatabaseUrl } from "./database";

const baseURL = process.env.FORGE_BROWSER_TEST_BASE_URL ?? "http://127.0.0.1:3100";

test("recovers from a malformed branch search page", async ({ page }) => {
  const suffix = randomBytes(5).toString("hex");
  const account = {
    email: `branch-response-${suffix}@example.test`,
    name: "Branch Response Tester",
    handle: `branchresponse${suffix}`,
    password: `${randomBytes(24).toString("base64url")}Aa1!`,
  };
  const org = `branch-response-${suffix}`;
  const repo = "branch-fixture";
  const db = new pg.Client({ connectionString: browserDatabaseUrl() });
  let organizationCreated = false;

  await page.goto("/login");
  await page.getByRole("button", { name: "Need an account? Register" }).click();
  await page.getByLabel("Email").fill(account.email);
  await page.getByLabel("Name").fill(account.name);
  await page.getByLabel("Handle").fill(account.handle);
  await page.getByLabel("Password", { exact: true }).fill(account.password);
  const registration = page.waitForResponse((response) => response.url().endsWith("/api/auth/register"));
  await page.getByRole("button", { name: "Create account" }).click();
  const registrationResponse = await registration;
  expect(registrationResponse.ok()).toBe(true);
  await expect(page).not.toHaveURL(/\/login/);

  await db.connect();
  try {
    const created = await page.request.post(`${baseURL}/api/repos`, {
      data: { orgSlug: org, name: repo, visibility: "public" },
    });
    expect(created.ok(), `repository setup returned HTTP ${created.status()}`).toBe(true);
    organizationCreated = true;
    const repoId = (await db.query(
      `SELECT r.id
       FROM repositories r
       JOIN organizations o ON o.id = r.org_id
       WHERE o.slug = $1 AND r.name = $2`,
      [org, repo],
    )).rows[0]?.id;
    expect(repoId).toBeDefined();
    await db.query(
      `INSERT INTO branches (repo_id, name, commit_sha, is_default)
       VALUES ($1, 'main', $2, true), ($1, 'response-fixture', $3, false)`,
      [repoId, "a".repeat(40), "b".repeat(40)],
    );

    const branchesEndpoint = `**/api/${org}/${repo}/branches**`;
    let searchRequests = 0;
    const malformedSearchOnce = async (route: import("@playwright/test").Route) => {
      const query = new URL(route.request().url()).searchParams.get("q");
      if (query !== "response-fixture") {
        await route.continue();
        return;
      }
      searchRequests++;
      if (searchRequests === 1) {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ branches: ["main", 42], nextCursor: null }),
        });
      } else {
        await route.continue();
      }
    };
    await page.route(branchesEndpoint, malformedSearchOnce);
    try {
      await page.goto(`/${org}/${repo}`);
      await page.getByRole("button", { name: "Select branch, current main" }).click();
      await page.getByRole("searchbox", { name: "Search branches" }).fill("response-fixture");
      const error = page.getByRole("alert").filter({ hasText: "Could not load branches." });
      await expect(error).toBeVisible();
      await error.getByRole("button", { name: "Retry" }).click();
      await expect(page.getByRole("option", { name: "response-fixture" })).toBeVisible();
      expect(searchRequests).toBe(2);
    } finally {
      await page.unroute(branchesEndpoint, malformedSearchOnce);
    }
  } finally {
    if (organizationCreated) await db.query("DELETE FROM organizations WHERE slug = $1", [org]);
    await db.end();
  }
});

test("paginates branches in an isolated repository without hiding its default branch", async ({ page }) => {
  const suffix = randomBytes(5).toString("hex");
  const account = {
    email: `branch-pagination-${suffix}@example.test`,
    name: "Branch Pagination Tester",
    handle: `branchpagination${suffix}`,
    password: `${randomBytes(24).toString("base64url")}Aa1!`,
  };
  const org = `branch-pagination-${suffix}`;
  const repo = "branch-fixture";
  const db = new pg.Client({ connectionString: browserDatabaseUrl() });
  let organizationCreated = false;

  await page.goto("/login");
  await page.getByRole("button", { name: "Need an account? Register" }).click();
  await page.getByLabel("Email").fill(account.email);
  await page.getByLabel("Name").fill(account.name);
  await page.getByLabel("Handle").fill(account.handle);
  await page.getByLabel("Password", { exact: true }).fill(account.password);
  const registration = page.waitForResponse((response) => response.url().endsWith("/api/auth/register"));
  await page.getByRole("button", { name: "Create account" }).click();
  const registrationResponse = await registration;
  expect(registrationResponse.ok()).toBe(true);
  await expect(page).not.toHaveURL(/\/login/);

  await db.connect();
  try {
    const created = await page.request.post(`${baseURL}/api/repos`, {
      data: { orgSlug: org, name: repo, visibility: "public" },
    });
    expect(created.ok(), `repository setup returned HTTP ${created.status()}`).toBe(true);
    organizationCreated = true;
    const repoId = (await db.query<{ id: number }>(
      `SELECT r.id
       FROM repositories r
       JOIN organizations o ON o.id = r.org_id
       WHERE o.slug = $1 AND r.name = $2`,
      [org, repo],
    )).rows[0]?.id;
    expect(repoId).toBeDefined();
    const inserted = await db.query(
      `INSERT INTO branches (repo_id, name, commit_sha, is_default, updated_at)
       SELECT $1, branch.name, repeat('1', 40), branch.name = 'main', now()
       FROM unnest(ARRAY['main']::text[] || ARRAY(
         SELECT 'pagination-fixture-' || lpad(series.number::text, 3, '0')
         FROM generate_series(1, 105) AS series(number)
       )) AS branch(name)`,
      [repoId],
    );
    expect(inserted.rowCount).toBe(106);

    const endpoint = `${baseURL}/api/${org}/${repo}/branches`;
    type BranchResponse = {
      branches: string[];
      defaultBranch: string;
      nextCursor: string | null;
      previousCursor: string | null;
    };
    const firstResponse = await page.context().request.get(`${endpoint}?limit=10`);
    expect(firstResponse.ok()).toBe(true);
    const first = await firstResponse.json() as BranchResponse;
    expect(first.defaultBranch).toBe("main");
    expect(first.branches).toEqual([
      "main",
      ...Array.from({ length: 9 }, (_, index) => `pagination-fixture-${String(index + 1).padStart(3, "0")}`),
    ]);
    expect(first.nextCursor).toBeTruthy();
    expect(first.previousCursor).toBeNull();

    const secondResponse = await page.context().request.get(
      `${endpoint}?limit=10&cursor=${encodeURIComponent(first.nextCursor!)}`,
    );
    expect(secondResponse.ok()).toBe(true);
    const second = await secondResponse.json() as BranchResponse;
    expect(second.branches).toEqual(
      Array.from({ length: 10 }, (_, index) => `pagination-fixture-${String(index + 10).padStart(3, "0")}`),
    );
    expect(second.previousCursor).toBeTruthy();
    const previousResponse = await page.context().request.get(
      `${endpoint}?limit=10&cursor=${encodeURIComponent(second.previousCursor!)}`,
    );
    expect(previousResponse.ok()).toBe(true);
    expect((await previousResponse.json() as BranchResponse).branches).toEqual(first.branches);
    expect((await page.context().request.get(`${endpoint}?limit=101`)).status()).toBe(400);
    expect((await page.context().request.get(`${endpoint}?cursor=not-base64!`)).status()).toBe(400);
    const filteredResponse = await page.context().request.get(`${endpoint}?q=pagination-fixture-105&limit=50`);
    expect(filteredResponse.ok()).toBe(true);
    expect((await filteredResponse.json() as BranchResponse).branches).toEqual(["pagination-fixture-105"]);
    expect((await page.context().request.get(`${endpoint}?q=${"x".repeat(257)}`)).status()).toBe(400);

    await page.goto(`/${org}/${repo}`);
    await page.getByRole("button", { name: /Select branch/ }).click();
    await page.getByRole("searchbox", { name: "Search branches" }).fill("pagination-fixture-105");
    const branchOption = page.getByRole("option", { name: "pagination-fixture-105" });
    await expect(branchOption).toBeVisible();
    await branchOption.click();
    await expect(page).toHaveURL(/ref=pagination-fixture-105/);

    await page.goto(`/${org}/${repo}/compare`);
    await page.getByRole("combobox", { name: "compare branch" }).fill("pagination-fixture-105");
    const compareBranchOption = page.getByRole("option", { name: "pagination-fixture-105" });
    await expect(compareBranchOption).toBeVisible();
    await compareBranchOption.click();
    await expect(page.getByRole("combobox", { name: "compare branch" })).toHaveValue("pagination-fixture-105");

    await page.goto(`/${org}/${repo}/branches`);
    const rows = page.locator(".branch-list-row");
    await expect(rows).toHaveCount(50);
    const defaultRow = page.locator('.branch-list-row[data-branch-name="main"]');
    await expect(defaultRow).toBeVisible();
    await expect(defaultRow.locator(".branch-list-actions a, .branch-list-actions button")).toHaveCount(0);
    await expect(rows.first()).toHaveAttribute("data-branch-name", "main");
    await page.getByRole("link", { name: "Next page" }).click();
    await expect(page).toHaveURL(/\?cursor=/);
    await expect(rows).toHaveCount(50);
    await expect(page.locator('.branch-list-row[data-branch-name="main"]')).toHaveCount(0);
    await expect(rows.first()).toHaveAttribute("data-branch-name", "pagination-fixture-050");
    await page.getByRole("link", { name: "Previous page" }).click();
    await expect(rows.first()).toHaveAttribute("data-branch-name", "main", { timeout: 30_000 });
    await expect(rows).toHaveCount(50);
  } finally {
    if (organizationCreated) await db.query("DELETE FROM organizations WHERE slug = $1", [org]);
    await db.end();
  }
});
