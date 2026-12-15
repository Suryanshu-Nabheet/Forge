import { randomBytes } from "node:crypto";
import pg from "pg";
import { expect, test } from "@playwright/test";
import { browserDatabaseUrl } from "./database";

const baseURL = process.env.FORGE_BROWSER_TEST_BASE_URL ?? "http://127.0.0.1:3100";

test("paginates more than 500 matching issues in an isolated repository", async ({ page }) => {
  test.setTimeout(180_000);
  const suffix = randomBytes(5).toString("hex");
  const account = {
    email: `issue-pagination-${suffix}@example.test`,
    name: "Issue Pagination Tester",
    handle: `issuepagination${suffix}`,
    password: `${randomBytes(24).toString("base64url")}Aa1!`,
  };
  const org = `issue-pagination-${suffix}`;
  const repo = "issue-fixture";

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

  const database = new pg.Client({ connectionString: browserDatabaseUrl() });
  let organizationCreated = false;
  await database.connect();
  try {
    const created = await page.request.post(`${baseURL}/api/repos`, {
      data: { orgSlug: org, name: repo, visibility: "public" },
    });
    expect(created.ok(), `repository setup returned HTTP ${created.status()}`).toBe(true);
    organizationCreated = true;
    const repository = await database.query<{ id: number }>(
      `SELECT r.id
       FROM repositories r
       JOIN organizations o ON o.id = r.org_id
       WHERE o.slug = $1 AND r.name = $2`,
      [org, repo],
    );
    expect(repository.rows).toHaveLength(1);
    const repoId = repository.rows[0]!.id;
    await database.query(
      `INSERT INTO intents (repo_id, number, title, status, kind, labels, triage_mode)
       SELECT $1, fixture_number, 'Issue pagination-fixture ' || fixture_number,
         CASE WHEN fixture_number > 503 THEN 'closed' ELSE 'open' END,
         'issue', '[]'::jsonb, 'none'
       FROM generate_series(3, 505) AS fixture_number`,
      [repoId],
    );

    await page.goto(`/${org}/${repo}/issues?state=open&q=pagination-fixture`);
    await expect(page.getByRole("heading", { name: "Issues", exact: true })).toBeVisible();
    const seenIssueNumbers = new Set<number>();
    let visitedPages = 0;
    while (visitedPages < 20) {
      const currentUrl = new URL(page.url());
      expect(currentUrl.searchParams.get("state")).toBe("open");
      expect(currentUrl.searchParams.get("q")).toBe("pagination-fixture");
      const displayedNumbers = await page.locator(".intent-list-number").allTextContents();
      expect(displayedNumbers).toHaveLength(visitedPages === 16 ? 21 : 30);
      for (const displayedNumber of displayedNumbers) {
        const number = Number(displayedNumber.replace("#", ""));
        expect(number).toBeGreaterThanOrEqual(3);
        expect(number).toBeLessThanOrEqual(503);
        seenIssueNumbers.add(number);
      }

      visitedPages++;
      const olderIssues = page.locator('.intent-pagination a[href*="before="]');
      if (await olderIssues.count() === 0) break;
      const expectedNextNumber = Number(displayedNumbers.at(-1)!.replace("#", "")) - 1;
      await olderIssues.click();
      await expect(page.locator(".intent-list-number").first()).toHaveText(`#${expectedNextNumber}`);
    }
    expect(visitedPages).toBe(17);
    expect(seenIssueNumbers.size).toBe(501);
    expect(seenIssueNumbers.has(3)).toBe(true);
    expect(seenIssueNumbers.has(503)).toBe(true);
  } finally {
    if (organizationCreated) await database.query("DELETE FROM organizations WHERE slug = $1", [org]);
    await database.end();
  }
});
