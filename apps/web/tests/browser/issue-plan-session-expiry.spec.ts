import { randomBytes } from "node:crypto";
import pg from "pg";
import { expect, test } from "@playwright/test";
import { browserDatabaseUrl } from "./database";

const baseURL = process.env.FORGE_BROWSER_TEST_BASE_URL ?? "http://127.0.0.1:3100";

test("issue plan and scaffold actions recover after session expiry", async ({ page }) => {
  test.setTimeout(120_000);
  const suffix = randomBytes(5).toString("hex");
  const account = {
    email: `issue-plan-${suffix}@example.test`,
    name: "Issue Plan Tester",
    handle: `issueplan${suffix}`,
    password: `${randomBytes(24).toString("base64url")}Aa1!`,
  };
  const repo = "plan-session-fixture";
  const issuePath = `/${account.handle}/${repo}/issues/1`;
  const issueApi = `/api/${account.handle}/${repo}/issues/1`;
  const database = new pg.Client({ connectionString: browserDatabaseUrl() });
  let organizationCreated = false;

  await page.goto("/login");
  await page.getByRole("button", { name: "Need an account? Register" }).click();
  await page.getByLabel("Email").fill(account.email);
  await page.getByLabel("Name").fill(account.name);
  await page.getByLabel("Handle").fill(account.handle);
  await page.getByLabel("Password", { exact: true }).fill(account.password);
  const registration = page.waitForResponse((response) => response.url().endsWith("/api/auth/register"));
  await page.getByRole("button", { name: "Create account" }).click();
  expect((await registration).ok()).toBe(true);

  await database.connect();
  try {
    const repository = await page.request.post(`${baseURL}/api/repos`, {
      data: { orgSlug: account.handle, name: repo, visibility: "public" },
    });
    expect(repository.ok(), `repository setup returned HTTP ${repository.status()}`).toBe(true);
    organizationCreated = true;

    const issue = await page.request.post(`${baseURL}/api/${account.handle}/${repo}/issues`, {
      data: {
        title: "Plan session recovery fixture",
        description: "Planning and scaffold controls should recover from an expired login.",
        kind: "intent",
      },
    });
    expect(issue.ok(), `issue setup returned HTTP ${issue.status()}`).toBe(true);
    expect(await issue.json()).toMatchObject({ number: 1 });

    await page.goto(issuePath);
    await expect(page.getByRole("heading", { name: "Plan session recovery fixture" })).toBeVisible();
    const actions = page.locator(".intent-plan-actions");
    const planButton = actions.getByRole("button", { name: "Draft implementation plan" });
    const scaffoldButton = actions.getByRole("button", { name: "Create branch scaffold" });
    const planEndpoint = `${issueApi}/plan`;
    let planAttempts = 0;
    await page.route(planEndpoint, async (route) => {
      if (route.request().method() === "POST") {
        planAttempts++;
        await route.fulfill({ status: 401, contentType: "application/json", body: JSON.stringify({ error: "session expired" }) });
      } else {
        await route.continue();
      }
    });
    await planButton.focus();
    await page.keyboard.press("Enter");
    let alert = actions.getByRole("alert");
    await expect(alert).toContainText("Your session ended. The plan was not queued.");
    const planSignIn = alert.getByRole("link", { name: "Sign in to continue" });
    await expect(planSignIn).toHaveAttribute("href", `/login?next=${encodeURIComponent(issuePath)}`);
    await expect(planButton).toBeDisabled();
    await expect(scaffoldButton).toBeDisabled();
    expect(planAttempts).toBe(1);

    await page.context().clearCookies();
    await planSignIn.click();
    await page.getByLabel("Email").fill(account.email);
    await page.getByLabel("Password", { exact: true }).fill(account.password);
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page).toHaveURL(new RegExp(`${issuePath}$`));
    await expect(page.getByRole("heading", { name: "Plan session recovery fixture" })).toBeVisible();
    await expect(page.locator(".intent-plan-actions").getByRole("button", { name: "Draft implementation plan" })).toBeEnabled();
    await expect(page.locator(".intent-plan-actions").getByRole("button", { name: "Create branch scaffold" })).toBeEnabled();
    await page.unroute(planEndpoint);

    const scaffoldEndpoint = `${issueApi}/scaffold`;
    let scaffoldAttempts = 0;
    await page.route(scaffoldEndpoint, async (route) => {
      if (route.request().method() === "POST") {
        scaffoldAttempts++;
        await route.fulfill({ status: 401, contentType: "application/json", body: JSON.stringify({ error: "session expired" }) });
      } else {
        await route.continue();
      }
    });
    const recoveredActions = page.locator(".intent-plan-actions");
    const recoveredScaffoldButton = recoveredActions.getByRole("button", { name: "Create branch scaffold" });
    await recoveredScaffoldButton.focus();
    await page.keyboard.press("Enter");
    alert = recoveredActions.getByRole("alert");
    await expect(alert).toContainText("Your session ended. No branch scaffold was created.");
    const scaffoldSignIn = alert.getByRole("link", { name: "Sign in to continue" });
    await expect(scaffoldSignIn).toHaveAttribute("href", `/login?next=${encodeURIComponent(issuePath)}`);
    await expect(recoveredScaffoldButton).toBeDisabled();
    expect(scaffoldAttempts).toBe(1);

    await page.context().clearCookies();
    await scaffoldSignIn.click();
    await page.getByLabel("Email").fill(account.email);
    await page.getByLabel("Password", { exact: true }).fill(account.password);
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page).toHaveURL(new RegExp(`${issuePath}$`));
    await expect(page.getByRole("heading", { name: "Plan session recovery fixture" })).toBeVisible();
    const scaffoldAfterSignIn = page.locator(".intent-plan-actions").getByRole("button", { name: "Create branch scaffold" });
    await expect(scaffoldAfterSignIn).toBeEnabled();
    await page.route(scaffoldEndpoint, (route) => route.fulfill({
      status: 201,
      contentType: "application/json",
      body: JSON.stringify({ ok: true, branch: "i1-session-retry" }),
    }));
    await scaffoldAfterSignIn.click();
    await expect(page.locator(".intent-plan-actions").getByRole("status"))
      .toHaveText("Scaffold branch created: i1-session-retry");
    expect(planAttempts).toBe(1);
    expect(scaffoldAttempts).toBe(1);
  } finally {
    if (organizationCreated) await database.query("DELETE FROM organizations WHERE slug = $1", [account.handle]);
    await database.end();
  }
});
