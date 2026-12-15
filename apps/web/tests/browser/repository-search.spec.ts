import { randomBytes } from "node:crypto";
import pg from "pg";
import { expect, test, type Page } from "@playwright/test";
import { browserDatabaseUrl } from "./database";

const baseURL = process.env.FORGE_BROWSER_TEST_BASE_URL ?? "http://127.0.0.1:3100";

test("searches repositories globally and within an isolated organization", async ({ page }) => {
  test.setTimeout(180_000);
  const suffix = randomBytes(5).toString("hex");
  const account = {
    email: "repository-search-" + suffix + "@example.test",
    name: "Repository Search Tester",
    handle: "repositorysearch" + suffix,
    password: randomBytes(24).toString("base64url") + "Aa1!",
  };
  const org = "repository-search-" + suffix;
  const targetRepo = "target-" + suffix;
  const targetDescription = "Browser coverage repository";
  const database = new pg.Client({ connectionString: browserDatabaseUrl() });
  let organizationCreated = false;
  let personalRepoCreated = false;

  await page.goto("/login");
  await page.getByRole("button", { name: "Need an account? Register" }).click();
  await page.getByLabel("Email").fill(account.email);
  await page.getByLabel("Name").fill(account.name);
  await page.getByLabel("Handle").fill(account.handle);
  await page.getByLabel("Password", { exact: true }).fill(account.password);
  const registration = page.waitForResponse((response) => response.url().endsWith("/api/auth/register"));
  await page.getByRole("button", { name: "Create account" }).click();
  expect((await registration).ok()).toBe(true);
  await expect(page).not.toHaveURL(/\/login/);

  await database.connect();
  try {
    for (const [orgSlug, name, description] of [
      [org, targetRepo, targetDescription],
      [account.handle, targetRepo, "Personal repository search target"],
    ]) {
      const response = await page.request.post(baseURL + "/api/repos", {
        data: { orgSlug, name, description, visibility: "public" },
      });
      expect(response.ok(), "target repository setup returned HTTP " + response.status()).toBe(true);
      if (orgSlug === org) organizationCreated = true;
      else personalRepoCreated = true;
    }

    for (let index = 1; index <= 31; index += 1) {
      const response = await page.request.post(baseURL + "/api/repos", {
        data: {
          orgSlug: org,
          name: "catalog-fixture-" + String(index).padStart(2, "0"),
          description: "Global repository search fixture",
          visibility: "public",
        },
      });
      expect(response.ok(), "catalog repository " + index + " setup returned HTTP " + response.status()).toBe(true);
    }

    await page.goto("/");
    await page.keyboard.press("Control+k");
    const palette = page.getByPlaceholder(/Jump to/);
    await palette.fill(targetRepo);
    await page.getByRole("option", { name: new RegExp("^" + org + "/" + targetRepo) }).click();
    await expect(page).toHaveURL(baseURL + "/" + org + "/" + targetRepo);
    await page.goto("/");
    const repositorySearch = page.getByRole("searchbox", { name: "Search repositories" });
    await repositorySearch.fill(targetRepo);
    await page.getByRole("button", { name: "Search", exact: true }).click();
    await expect(page).toHaveURL(new RegExp("[?&]q=" + targetRepo));
    const matchingRepositories = page.locator(".workspace-repository");
    await expect(matchingRepositories).toHaveCount(2);
    await expect(matchingRepositories.filter({ hasText: org + "/" + targetRepo })).toHaveCount(1);
    await expect(matchingRepositories.filter({ hasText: account.handle + "/" + targetRepo })).toHaveCount(1);

    await repositorySearch.fill("catalog-fixture");
    await page.getByRole("button", { name: "Search", exact: true }).click();
    await expect(page.locator(".workspace-repository")).toHaveCount(30);
    await page.getByRole("link", { name: "Older repositories" }).click();
    await expect(page.locator(".workspace-repository")).toHaveCount(1);
    await expect(page.getByRole("searchbox", { name: "Search repositories" })).toHaveValue("catalog-fixture");
    await page.getByRole("link", { name: "Newer repositories" }).click();
    await expect.poll(() => {
      const url = new URL(page.url());
      return url.searchParams.get("direction") + ":" + url.searchParams.get("q");
    }).toBe("newer:catalog-fixture");
    await expect(page.locator(".workspace-repository")).toHaveCount(30);

    await repositorySearch.fill("no-such-repository");
    await page.getByRole("button", { name: "Search", exact: true }).click();
    await expect(page.getByRole("heading", { name: "No repositories match this search" })).toBeVisible();
    await page.locator(".workspace-repository-toolbar").getByRole("link", { name: "Clear repository search" }).click();
    await expect(page.getByRole("searchbox", { name: "Search repositories" })).toHaveValue("");
    await expect(page.locator(".workspace-repository")).toHaveCount(30);

    await page.goto("/" + org);
    const organizationSearch = page.getByRole("searchbox", { name: "Search repositories" });
    const organizationQuery = "Global repository search fixture";
    await organizationSearch.fill(organizationQuery);
    await page.getByRole("button", { name: "Search", exact: true }).click();
    await expect(page.locator(".org-repository-row")).toHaveCount(30);
    expect(new URL(page.url()).searchParams.get("q")).toBe(organizationQuery);
    expect(new URL(page.url()).searchParams.has("cursor")).toBe(false);

    await page.getByRole("link", { name: "Older repositories" }).click();
    await expect(page.locator(".org-repository-row")).toHaveCount(1);
    await expect(page.getByRole("searchbox", { name: "Search repositories" })).toHaveValue(organizationQuery);
    const olderPage = new URL(page.url());
    expect(olderPage.searchParams.get("q")).toBe(organizationQuery);
    expect(olderPage.searchParams.get("direction")).toBe("older");
    expect(olderPage.searchParams.has("cursor")).toBe(true);
    await expectHistoryNavigation(page, "back", async () => {
      const url = new URL(page.url());
      expect(url.searchParams.get("q")).toBe(organizationQuery);
      expect(url.searchParams.has("cursor")).toBe(false);
      await expect(page.locator(".org-repository-row")).toHaveCount(30);
    });
    await expectHistoryNavigation(page, "forward", async () => {
      const url = new URL(page.url());
      expect(url.searchParams.get("q")).toBe(organizationQuery);
      expect(url.searchParams.has("cursor")).toBe(true);
      await expect(page.locator(".org-repository-row")).toHaveCount(1);
    });
    await page.getByRole("link", { name: "Newer repositories" }).click();
    await expect(page.locator(".org-repository-row")).toHaveCount(30);

    await organizationSearch.fill(targetDescription);
    await page.getByRole("button", { name: "Search", exact: true }).click();
    await expect(page.locator(".org-repository-row")).toHaveCount(1);
    await expect(page.locator(".org-repository-row")).toContainText(targetRepo);

    await organizationSearch.fill("no-organization-match");
    await page.getByRole("button", { name: "Search", exact: true }).click();
    await expect(page.getByRole("heading", { name: "No repositories match this search" })).toBeVisible();
    await expect(page.getByText("Try a different repository name or description.")).toBeVisible();
    await page.locator(".org-repository-toolbar").getByRole("link", { name: "Clear repository search" }).click();
    await expect(page).toHaveURL(new RegExp("/" + org + "$"));
    await expect(page.getByRole("searchbox", { name: "Search repositories" })).toHaveValue("");
    await expect(page.locator(".org-repository-row")).toHaveCount(30);
  } finally {
    if (personalRepoCreated) {
      await page.request.delete(baseURL + "/api/orgs/" + account.handle + "/repos/" + targetRepo).catch(() => undefined);
    }
    if (organizationCreated) await database.query("DELETE FROM organizations WHERE slug = $1", [org]);
    await database.end();
  }
});

async function expectHistoryNavigation(
  page: Page,
  direction: "back" | "forward",
  verifyDestination: () => Promise<void>,
): Promise<void> {
  if (direction === "back") await page.goBack();
  else await page.goForward();
  await verifyDestination();
  await expect(page.locator('.repo-navigation-progress[aria-label="Loading repository"]')).toBeHidden();
}
