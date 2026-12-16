import { randomBytes } from "node:crypto";
import pg from "pg";
import { expect, test } from "@playwright/test";
import { browserDatabaseUrl } from "./database";

const baseURL = process.env.FORGE_BROWSER_TEST_BASE_URL ?? "http://127.0.0.1:3100";

test("organization member actions recover from session expiry without changing the roster", async ({ page }) => {
  test.setTimeout(120_000);
  const suffix = randomBytes(5).toString("hex");
  const owner = {
    email: `org-members-${suffix}@example.test`,
    name: "Organization Owner",
    handle: `orgmembers${suffix}`,
    password: `${randomBytes(24).toString("base64url")}Aa1!`,
  };
  const member = {
    email: `org-member-${suffix}@example.test`,
    name: "Organization Member",
    handle: `orgmember${suffix}`,
    password: `${randomBytes(24).toString("base64url")}Aa1!`,
  };
  const org = owner.handle;
  const settingsPath = `/${org}`;
  const membersEndpoint = `**/api/orgs/${org}/members`;
  const database = new pg.Client({ connectionString: browserDatabaseUrl() });
  const browser = page.context().browser();
  if (!browser) throw new Error("The organization session test requires a browser context.");
  const memberContext = await browser.newContext({ baseURL });
  const memberPage = await memberContext.newPage();
  let organizationCreated = false;

  try {
    await page.goto("/login");
    await page.getByRole("button", { name: "Need an account? Register" }).click();
    await page.getByLabel("Email").fill(owner.email);
    await page.getByLabel("Name").fill(owner.name);
    await page.getByLabel("Handle").fill(owner.handle);
    await page.getByLabel("Password", { exact: true }).fill(owner.password);
    const ownerRegistration = page.waitForResponse((response) => response.url().endsWith("/api/auth/register"));
    await page.getByRole("button", { name: "Create account" }).click();
    expect((await ownerRegistration).ok()).toBe(true);

    const repository = await page.request.post(`${baseURL}/api/repos`, {
      data: { orgSlug: org, name: "member-session-fixture", visibility: "public" },
    });
    expect(repository.ok(), `repository setup returned HTTP ${repository.status()}`).toBe(true);
    organizationCreated = true;

    await memberPage.goto("/login");
    await memberPage.getByRole("button", { name: "Need an account? Register" }).click();
    await memberPage.getByLabel("Email").fill(member.email);
    await memberPage.getByLabel("Name").fill(member.name);
    await memberPage.getByLabel("Handle").fill(member.handle);
    await memberPage.getByLabel("Password", { exact: true }).fill(member.password);
    const memberRegistration = memberPage.waitForResponse((response) => response.url().endsWith("/api/auth/register"));
    await memberPage.getByRole("button", { name: "Create account" }).click();
    expect((await memberRegistration).ok()).toBe(true);

    const added = await page.request.post(`${baseURL}/api/orgs/${org}/members`, {
      data: { handle: member.handle, role: "write" },
    });
    expect(added.ok(), `member setup returned HTTP ${added.status()}`).toBe(true);
    await page.goto(settingsPath);

    const membersPanel = page.getByRole("region", { name: "Members" });
    const ownerRow = membersPanel.locator(".divide-y > div").filter({ hasText: `@${owner.handle}` });
    const memberRow = membersPanel.locator(".divide-y > div").filter({ hasText: `@${member.handle}` });
    await expect(ownerRow).toContainText("admin · owner");
    await expect(ownerRow.getByRole("combobox")).toHaveCount(0);
    await expect(ownerRow.getByRole("button", { name: "Remove" })).toHaveCount(0);
    const reviewerRole = page.getByLabel(`Role for @${member.handle}`);

    let roleAttempts = 0;
    await page.route(membersEndpoint, async (route) => {
      if (route.request().method() === "PATCH") {
        roleAttempts++;
        await route.fulfill({ status: 401, contentType: "application/json", body: JSON.stringify({ error: "session expired" }) });
      } else {
        await route.continue();
      }
    });
    await reviewerRole.selectOption("read");
    let alert = membersPanel.getByRole("alert");
    await expect(alert).toContainText("Your session ended. The member role was not changed.");
    const roleSignIn = alert.getByRole("link", { name: "Sign in to continue" });
    await expect(roleSignIn).toHaveAttribute("href", `/login?next=${encodeURIComponent(settingsPath)}`);
    await expect(reviewerRole).toHaveValue("write");
    await expect(reviewerRole).toBeDisabled();
    await expect(memberRow.getByRole("button", { name: "Remove" })).toBeDisabled();
    await expect(ownerRow).toContainText("admin · owner");
    expect(roleAttempts).toBe(1);

    await page.context().clearCookies();
    await roleSignIn.click();
    await page.getByLabel("Email").fill(owner.email);
    await page.getByLabel("Password", { exact: true }).fill(owner.password);
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page).toHaveURL(new RegExp(`${settingsPath}$`));
    const recoveredPanel = page.getByRole("region", { name: "Members" });
    const recoveredMemberRow = recoveredPanel.locator(".divide-y > div").filter({ hasText: `@${member.handle}` });
    const recoveredRole = page.getByLabel(`Role for @${member.handle}`);
    await expect(recoveredRole).toHaveValue("write");
    await expect(recoveredRole).toBeEnabled();
    await page.unroute(membersEndpoint);

    let removalAttempts = 0;
    await page.route(membersEndpoint, async (route) => {
      if (route.request().method() === "DELETE") {
        removalAttempts++;
        await route.fulfill({ status: 401, contentType: "application/json", body: JSON.stringify({ error: "session expired" }) });
      } else {
        await route.continue();
      }
    });
    page.once("dialog", (dialog) => { void dialog.accept(); });
    await recoveredMemberRow.getByRole("button", { name: "Remove" }).click();
    alert = recoveredPanel.getByRole("alert");
    await expect(alert).toContainText("Your session ended. The member was not removed.");
    const removalSignIn = alert.getByRole("link", { name: "Sign in to continue" });
    await expect(removalSignIn).toHaveAttribute("href", `/login?next=${encodeURIComponent(settingsPath)}`);
    await expect(recoveredMemberRow).toBeVisible();
    await expect(recoveredMemberRow.getByRole("button", { name: "Remove" })).toBeDisabled();
    await expect(recoveredRole).toBeDisabled();
    expect(removalAttempts).toBe(1);

    await page.context().clearCookies();
    await removalSignIn.click();
    await page.getByLabel("Email").fill(owner.email);
    await page.getByLabel("Password", { exact: true }).fill(owner.password);
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page).toHaveURL(new RegExp(`${settingsPath}$`));
    const finalPanel = page.getByRole("region", { name: "Members" });
    const finalMemberRow = finalPanel.locator(".divide-y > div").filter({ hasText: `@${member.handle}` });
    await expect(finalMemberRow).toBeVisible();
    await expect(page.getByLabel(`Role for @${member.handle}`)).toHaveValue("write");

    const rosterResponse = await page.context().request.get(`${baseURL}/api/orgs/${org}/members`);
    expect(rosterResponse.ok()).toBe(true);
    const roster = await rosterResponse.json() as { members: Array<{ userId: number; isOwner: boolean }> };
    const ownerMember = roster.members.find((entry) => entry.isOwner);
    if (!ownerMember) throw new Error("The organization roster must identify its owner.");
    const ownerRoleResponse = await page.context().request.patch(`${baseURL}/api/orgs/${org}/members`, {
      data: { userId: ownerMember.userId, role: "read" },
    });
    expect(ownerRoleResponse.status()).toBe(400);
    const ownerRemovalResponse = await page.context().request.delete(`${baseURL}/api/orgs/${org}/members`, {
      data: { userId: ownerMember.userId },
    });
    expect(ownerRemovalResponse.status()).toBe(400);
    await expect(finalPanel.locator(".divide-y > div").filter({ hasText: `@${owner.handle}` })).toContainText("admin · owner");
  } finally {
    await memberContext.close();
    if (organizationCreated) {
      await database.connect();
      await database.query("DELETE FROM organizations WHERE slug = $1", [org]);
      await database.end();
    }
  }
});
