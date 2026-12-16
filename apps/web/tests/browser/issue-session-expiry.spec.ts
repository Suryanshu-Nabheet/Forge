import { randomBytes } from "node:crypto";
import pg from "pg";
import { expect, test } from "@playwright/test";
import { browserDatabaseUrl } from "./database";

const baseURL = process.env.FORGE_BROWSER_TEST_BASE_URL ?? "http://127.0.0.1:3100";

test("shows sign-in recovery when an issue mutation loses its session", async ({ page }) => {
  test.setTimeout(120_000);
  const suffix = randomBytes(5).toString("hex");
  const account = {
    email: `issue-session-${suffix}@example.test`,
    name: "Issue Session Tester",
    handle: `issuesession${suffix}`,
    password: `${randomBytes(24).toString("base64url")}Aa1!`,
  };
  const repo = "session-fixture";
  const issuePath = `/${account.handle}/${repo}/issues/1`;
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
  await expect(page).not.toHaveURL(/\/login/);

  await database.connect();
  try {
    const repository = await page.request.post(`${baseURL}/api/repos`, {
      data: { orgSlug: account.handle, name: repo, visibility: "public" },
    });
    expect(repository.ok(), `repository setup returned HTTP ${repository.status()}`).toBe(true);
    organizationCreated = true;

    const issue = await page.request.post(`${baseURL}/api/${account.handle}/${repo}/issues`, {
      data: { title: "Session expiry fixture", description: "The close mutation should recover from an expired session.", kind: "issue" },
    });
    expect(issue.ok(), `issue setup returned HTTP ${issue.status()}`).toBe(true);
    expect(await issue.json()).toMatchObject({ number: 1 });
    const seedComment = await page.request.post(`${baseURL}/api/${account.handle}/${repo}/issues/1/comments`, {
      data: { body: "Existing discussion thread." },
    });
    expect(seedComment.ok(), `comment setup returned HTTP ${seedComment.status()}`).toBe(true);

    await page.goto(issuePath);
    await expect(page.getByRole("heading", { name: "Session expiry fixture" })).toBeVisible();
    await expect(page.locator(".intent-status-pill")).toHaveText("Open");
    const repositoryNavigation = page.getByRole("navigation", { name: "Repository navigation" });
    await expect(repositoryNavigation.getByRole("link", { name: "Issues 1 open", exact: true })).toBeVisible();

    const mutationPath = `/api/${account.handle}/${repo}/issues/1`;
    let mutationAttempts = 0;
    let resolveMutationStarted: () => void = () => {};
    const mutationStarted = new Promise<void>((resolve) => { resolveMutationStarted = resolve; });
    let releaseUnauthorizedResponse: () => void = () => {};
    const unauthorizedResponseHeld = new Promise<void>((resolve) => { releaseUnauthorizedResponse = resolve; });
    await page.route(mutationPath, async (route) => {
      if (route.request().method() !== "PATCH") {
        await route.continue();
        return;
      }
      mutationAttempts++;
      resolveMutationStarted();
      await unauthorizedResponseHeld;
      await route.fulfill({
        status: 401,
        contentType: "application/json",
        body: JSON.stringify({ error: "session expired" }),
      });
    });

    try {
      await page.getByRole("button", { name: "Close", exact: true }).click();
      await mutationStarted;
      await expect(page.getByRole("button", { name: "Close", exact: true })).toBeDisabled();
    } finally {
      releaseUnauthorizedResponse();
    }

    const alert = page.getByRole("alert").filter({ hasText: "Your session ended" });
    await expect(alert).toContainText("This change was not saved.");
    await expect(alert.getByRole("link", { name: "Sign in to continue" }))
      .toHaveAttribute("href", `/login?next=${encodeURIComponent(issuePath)}`);
    await expect(page.getByRole("button", { name: "Close", exact: true })).toBeDisabled();
    await expect(page.locator(".intent-status-pill")).toHaveText("Open");
    await expect(repositoryNavigation.getByRole("link", { name: "Issues 1 open", exact: true })).toBeVisible();
    expect(mutationAttempts).toBe(1);
    await page.unroute(mutationPath);

    await page.reload();
    await expect(page.getByRole("heading", { name: "Session expiry fixture" })).toBeVisible();
    await expect(page.locator(".intent-status-pill")).toHaveText("Open");

    const commentsPath = `/api/${account.handle}/${repo}/issues/1/comments`;
    await page.route(commentsPath, (route) => route.fulfill({
      status: 401,
      contentType: "application/json",
      body: JSON.stringify({ error: "session expired" }),
    }));
    const commentDraft = "Keep this new comment as a draft.";
    await page.getByLabel("Write a comment").fill(commentDraft);
    await page.getByRole("button", { name: "Comment", exact: true }).click();
    const commentAlert = page.getByRole("alert").filter({ hasText: "Your session ended" });
    await expect(commentAlert).toContainText("This comment was not saved.");
    await expect(commentAlert.getByRole("link", { name: "Sign in to continue" }))
      .toHaveAttribute("href", `/login?next=${encodeURIComponent(issuePath)}`);
    await expect(page.getByLabel("Write a comment")).toHaveValue(commentDraft);
    await expect(page.getByRole("button", { name: "Comment", exact: true })).toBeDisabled();

    await page.unroute(commentsPath);
    await page.reload();
    await page.getByRole("article").filter({ hasText: "Existing discussion thread." }).getByRole("button", { name: "Reply" }).click();
    const replyDraft = "Keep this reply as a draft too.";
    await page.getByLabel("Write a reply").fill(replyDraft);
    await page.route(commentsPath, (route) => route.fulfill({
      status: 401,
      contentType: "application/json",
      body: JSON.stringify({ error: "session expired" }),
    }));
    await page.getByRole("button", { name: "Post reply" }).click();
    const replyAlert = page.getByRole("alert").filter({ hasText: "Your session ended" });
    await expect(replyAlert.getByRole("link", { name: "Sign in to continue" }))
      .toHaveAttribute("href", `/login?next=${encodeURIComponent(issuePath)}`);
    await expect(page.getByLabel("Write a reply")).toHaveValue(replyDraft);
    await expect(page.getByRole("button", { name: "Post reply" })).toBeDisabled();
    await page.unroute(commentsPath);
  } finally {
    if (organizationCreated) await database.query("DELETE FROM organizations WHERE slug = $1", [account.handle]);
    await database.end();
  }
});
