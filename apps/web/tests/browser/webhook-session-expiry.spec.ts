import { randomBytes } from "node:crypto";
import { expect, test } from "@playwright/test";

const baseURL = process.env.FORGE_BROWSER_TEST_BASE_URL ?? "http://127.0.0.1:3100";

test("webhook mutations keep safe state and offer sign-in recovery after session expiry", async ({ page }) => {
  const suffix = randomBytes(5).toString("hex");
  const org = "webhook-expiry-" + suffix;
  const repo = "webhook-fixture";
  const account = {
    email: "webhook-expiry-" + suffix + "@example.test",
    name: "Webhook Expiry Tester",
    handle: "webhookexpiry" + suffix,
    password: randomBytes(24).toString("base64url") + "Aa1!",
  };
  const settingsPath = `/${org}/${repo}/settings`;
  const hooksEndpoint = `**/api/${org}/${repo}/hooks`;
  const hookList = {
    webhooks: [{
      id: 9021,
      url: "https://hooks.example.test/forge",
      events: ["push"],
      active: true,
      createdAt: "2026-01-01T12:00:00.000Z",
      deliveries: [{
        id: 7001,
        event: "push",
        status: "failed",
        responseStatus: 503,
        durationMs: 12,
        error: "endpoint unavailable",
        createdAt: "2026-01-01T12:00:00.000Z",
      }],
    }],
  };

  await page.goto("/login");
  await page.getByRole("button", { name: "Need an account? Register" }).click();
  await page.getByLabel("Email").fill(account.email);
  await page.getByLabel("Name").fill(account.name);
  await page.getByLabel("Handle").fill(account.handle);
  await page.getByLabel("Password", { exact: true }).fill(account.password);
  const registration = page.waitForResponse((response) => response.url().endsWith("/api/auth/register"));
  await page.getByRole("button", { name: "Create account" }).click();
  expect((await registration).ok()).toBe(true);

  const created = await page.request.post(baseURL + "/api/repos", {
    data: { orgSlug: org, name: repo, visibility: "public" },
  });
  expect(created.ok(), "repository setup returned HTTP " + created.status()).toBe(true);

  const attempts = { POST: 0, DELETE: 0, PUT: 0 };
  await page.route(hooksEndpoint, async (route) => {
    const method = route.request().method();
    if (method === "GET") {
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(hookList) });
      return;
    }
    if (method in attempts) attempts[method as keyof typeof attempts]++;
    await route.fulfill({
      status: 401,
      contentType: "application/json",
      body: JSON.stringify({ error: "session expired" }),
    });
  });

  try {
    await page.goto(settingsPath);
    const createUrl = "https://ci.example.test/hooks/forge";
    await page.getByLabel("Webhook URL").fill(createUrl);
    await page.getByLabel("pull_request", { exact: true }).check();
    await page.getByRole("button", { name: "Add webhook" }).click();
    let alert = page.getByRole("alert").filter({ hasText: "Your session ended" });
    await expect(alert).toContainText("Your session ended. This webhook was not saved.");
    await expect(alert.getByRole("link", { name: "Sign in to continue" }))
      .toHaveAttribute("href", `/login?next=${encodeURIComponent(settingsPath)}`);
    await expect(page.getByLabel("Webhook URL")).toHaveValue(createUrl);
    await expect(page.getByLabel("pull_request", { exact: true })).toBeChecked();
    await expect(page.getByRole("button", { name: "Add webhook" })).toBeDisabled();
    expect(attempts.POST).toBe(1);

    await page.reload();
    await page.getByRole("button", { name: "Delete", exact: true }).click();
    await expect.poll(() => attempts.DELETE).toBe(1);
    alert = page.getByRole("alert").filter({ hasText: "Your session ended" });
    await expect(alert).toContainText("Your session ended. This webhook deletion was not saved.");
    await expect(alert.getByRole("link", { name: "Sign in to continue" }))
      .toHaveAttribute("href", `/login?next=${encodeURIComponent(settingsPath)}`);
    await expect(page.getByRole("button", { name: "Delete", exact: true })).toBeDisabled();
    expect(attempts.DELETE).toBe(1);

    await page.reload();
    await page.getByRole("button", { name: "Retry this delivery" }).click();
    await expect.poll(() => attempts.PUT).toBe(1);
    alert = page.getByRole("alert").filter({ hasText: "Your session ended" });
    await expect(alert).toContainText("Your session ended. This delivery retry was not saved.");
    await expect(alert.getByRole("link", { name: "Sign in to continue" }))
      .toHaveAttribute("href", `/login?next=${encodeURIComponent(settingsPath)}`);
    await expect(page.getByRole("button", { name: "Retry this delivery" })).toBeDisabled();
    expect(attempts.PUT).toBe(1);
  } finally {
    await page.unroute(hooksEndpoint).catch(() => undefined);
    await page.request.delete(baseURL + "/api/orgs/" + org + "/repos/" + repo).catch(() => undefined);
  }
});
