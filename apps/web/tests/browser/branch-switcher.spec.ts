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
