import { randomBytes } from "node:crypto";
import { expect, test } from "@playwright/test";

const baseURL = process.env.FORGE_BROWSER_TEST_BASE_URL ?? "http://127.0.0.1:3100";

test("webhook settings expose keyboard recovery and fit a narrow viewport", async ({ page }) => {
  test.setTimeout(120_000);
  const suffix = randomBytes(5).toString("hex");
  const org = `webhook-responsive-${suffix}`;
  const repo = "webhook-fixture";
  const account = {
    email: `webhook-responsive-${suffix}@example.test`,
    name: "Webhook Responsive Tester",
    handle: `webhookresponsive${suffix}`,
    password: `${randomBytes(24).toString("base64url")}Aa1!`,
  };
  const settingsPath = `/${org}/${repo}/settings`;
  const hooksEndpoint = `**/api/${org}/${repo}/hooks`;
  let releaseInitialResponse: () => void = () => {};
  let resolveInitialRequest: () => void = () => {};
  const initialResponseReleased = new Promise<void>((resolve) => { releaseInitialResponse = resolve; });
  const initialRequestStarted = new Promise<void>((resolve) => { resolveInitialRequest = resolve; });
  let listRequests = 0;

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

  await page.setViewportSize({ width: 320, height: 900 });
  await page.route(hooksEndpoint, async (route) => {
    if (route.request().method() !== "GET") {
      await route.continue();
      return;
    }
    listRequests++;
    if (listRequests === 1) {
      resolveInitialRequest();
      await initialResponseReleased;
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ error: "webhook list temporarily unavailable" }),
      });
      return;
    }
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ webhooks: [] }) });
  });

  try {
    await page.goto(settingsPath);
    const loading = page.getByRole("status").filter({ hasText: "Loading webhooks…" });
    await expect(loading).toBeVisible();
    await initialRequestStarted;
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

    releaseInitialResponse();
    const alert = page.getByRole("alert").filter({ hasText: "Could not load webhooks" });
    await expect(alert).toHaveText("Could not load webhooks: webhook list temporarily unavailable");
    const retry = page.getByRole("button", { name: "Retry loading webhooks" });
    await retry.focus();
    await expect(retry).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.getByText("No webhooks registered.")).toBeVisible();
    expect(listRequests).toBe(2);
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

    const urlInput = page.getByLabel("Webhook URL");
    await urlInput.focus();
    await page.keyboard.type("https://ci.example.test/hooks/forge");
    await expect(urlInput).toHaveValue("https://ci.example.test/hooks/forge");
    await expect(page.getByRole("button", { name: "Add webhook" })).toBeEnabled();
    const pullRequestEvent = page.getByLabel("pull_request", { exact: true });
    await pullRequestEvent.focus();
    await page.keyboard.press("Space");
    await expect(pullRequestEvent).toBeChecked();
    const formBounds = await urlInput.evaluate((element) => {
      const rect = element.getBoundingClientRect();
      return { left: rect.left, right: rect.right, width: rect.width };
    });
    expect(formBounds.width).toBeGreaterThan(0);
    expect(formBounds.left).toBeGreaterThanOrEqual(0);
    expect(formBounds.right).toBeLessThanOrEqual(320);
  } finally {
    releaseInitialResponse();
    await page.unroute(hooksEndpoint).catch(() => undefined);
    await page.request.delete(`${baseURL}/api/orgs/${org}/repos/${repo}`).catch(() => undefined);
  }
});
