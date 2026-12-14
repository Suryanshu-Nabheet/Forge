import { randomBytes } from "node:crypto";
import { expect, test } from "@playwright/test";

const baseURL = process.env.FORGE_BROWSER_TEST_BASE_URL ?? "http://127.0.0.1:3100";

test("rejects malformed webhook records and keeps the retry action available", async ({ page }) => {
  const suffix = randomBytes(5).toString("hex");
  const org = "webhook-response-" + suffix;
  const repo = "webhook-fixture";
  const account = {
    email: "webhook-response-" + suffix + "@example.test",
    name: "Webhook Response Tester",
    handle: "webhookresponse" + suffix,
    password: randomBytes(24).toString("base64url") + "Aa1!",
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

  const hooksEndpoint = "**/api/" + org + "/" + repo + "/hooks";
  let listRequests = 0;
  const malformedOnce = async (route: import("@playwright/test").Route) => {
    if (route.request().method() !== "GET") {
      await route.continue();
      return;
    }
    listRequests++;
    if (listRequests === 1) {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ webhooks: [{
          id: 1,
          url: "https://hooks.example.test/forge",
          events: ["push"],
          active: true,
          createdAt: "2026-12-14T12:00:00.000Z",
          deliveries: [{ id: 1, event: "push", status: "failed", responseStatus: "503", durationMs: 12, error: null, createdAt: "2026-12-14T12:00:00.000Z" }],
        }] }),
      });
    } else {
      await route.continue();
    }
  };

  await page.route(hooksEndpoint, malformedOnce);
  try {
    await page.goto("/" + org + "/" + repo + "/settings");
    const error = page.getByRole("alert").filter({ hasText: "The server returned an invalid webhook list." });
    await expect(error).toBeVisible();
    const retry = page.getByRole("button", { name: "Retry loading webhooks" });
    await expect(retry).toBeVisible();
    await retry.click();
    await expect(page.getByText("No webhooks registered.")).toBeVisible();
    expect(listRequests).toBe(2);
  } finally {
    await page.unroute(hooksEndpoint, malformedOnce);
    await page.request.delete(baseURL + "/api/orgs/" + org + "/repos/" + repo).catch(() => undefined);
  }
});
