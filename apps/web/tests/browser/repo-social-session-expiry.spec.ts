import { randomBytes } from "node:crypto";
import { expect, test } from "@playwright/test";

const baseURL = process.env.FORGE_BROWSER_TEST_BASE_URL ?? "http://127.0.0.1:3100";

test("repository social actions recover from session expiry without phantom counts", async ({ page }) => {
  test.setTimeout(120_000);
  const suffix = randomBytes(5).toString("hex");
  const org = `social-session-${suffix}`;
  const repo = "social-session-fixture";
  const account = {
    email: `social-session-${suffix}@example.test`,
    name: "Social Session Tester",
    handle: `socialsession${suffix}`,
    password: `${randomBytes(24).toString("base64url")}Aa1!`,
  };
  const repoPath = `/${org}/${repo}`;

  await page.goto("/login");
  await page.getByRole("button", { name: "Need an account? Register" }).click();
  await page.getByLabel("Email").fill(account.email);
  await page.getByLabel("Name").fill(account.name);
  await page.getByLabel("Handle").fill(account.handle);
  await page.getByLabel("Password", { exact: true }).fill(account.password);
  const registration = page.waitForResponse((response) => response.url().endsWith("/api/auth/register"));
  await page.getByRole("button", { name: "Create account" }).click();
  expect((await registration).ok()).toBe(true);

  const created = await page.request.post(`${baseURL}/api/repos`, {
    data: { orgSlug: org, name: repo, visibility: "public" },
  });
  expect(created.ok(), `repository setup returned HTTP ${created.status()}`).toBe(true);
  await page.goto(repoPath);

  const actions = [
    { path: `/api/${org}/${repo}/star`, label: /^Star\b/, message: "Your session ended. The repository was not starred." },
    { path: `/api/${org}/${repo}/watch`, label: /^Watch\b/, message: "Your session ended. The repository was not added to your watch list." },
    { path: `/api/${org}/${repo}/fork`, label: /^Fork\b/, message: "Your session ended. No fork was created." },
  ];

  for (const action of actions) {
    const routePattern = `**${action.path}`;
    await page.route(routePattern, (route) => route.fulfill({
      status: 401,
      contentType: "application/json",
      body: JSON.stringify({ error: "session expired" }),
    }));
    await page.getByRole("button", { name: action.label }).click();
    const alert = page.locator(".repo-social [role=alert]");
    await expect(alert).toContainText(action.message);
    const signIn = alert.getByRole("link", { name: "Sign in to continue" });
    await expect(signIn).toHaveAttribute("href", `/login?next=${encodeURIComponent(repoPath)}`);
    await expect(page.getByRole("button", { name: /^Star\b/ })).toBeDisabled();
    await expect(page.getByRole("button", { name: /^Watch\b/ })).toBeDisabled();
    await expect(page.getByRole("button", { name: /^Fork\b/ })).toBeDisabled();
    await expect(page.getByRole("button", { name: /^Star\b/ })).toHaveText(/^Star\s*0$/);
    await expect(page.getByRole("button", { name: /^Watch\b/ })).toHaveText(/^Watch\s*0$/);
    await expect(page.getByRole("button", { name: /^Fork\b/ })).toHaveText(/^Fork\s*0$/);

    await page.context().clearCookies();
    await signIn.click();
    await page.getByLabel("Email").fill(account.email);
    await page.getByLabel("Password", { exact: true }).fill(account.password);
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page).toHaveURL(new RegExp(`${repoPath}$`));
    await expect(page.getByRole("button", { name: /^Star\b/ })).toBeEnabled();
    await expect(page.getByRole("button", { name: /^Watch\b/ })).toBeEnabled();
    await expect(page.getByRole("button", { name: /^Fork\b/ })).toBeEnabled();
    await page.unroute(routePattern);
  }

  await page.reload();
  await expect(page.getByRole("button", { name: /^Star\b/ })).toHaveText(/^Star\s*0$/);
  await expect(page.getByRole("button", { name: /^Watch\b/ })).toHaveText(/^Watch\s*0$/);
  await expect(page.getByRole("button", { name: /^Fork\b/ })).toHaveText(/^Fork\s*0$/);
  await page.request.delete(`${baseURL}/api/orgs/${org}/repos/${repo}`).catch(() => undefined);
});
