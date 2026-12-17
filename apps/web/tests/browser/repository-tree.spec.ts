import { execFile } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { randomBytes } from "node:crypto";
import pg from "pg";
import { expect, test } from "@playwright/test";
import { browserDatabaseUrl } from "./database";

const exec = promisify(execFile);
const baseURL = process.env.FORGE_BROWSER_TEST_BASE_URL ?? "http://127.0.0.1:3100";

test("repository tree exposes folder, file, parent, selection, and branch state to keyboard users", async ({ page }) => {
  const suffix = randomBytes(5).toString("hex");
  const account = {
    email: `repo-tree-${suffix}@example.test`,
    name: "Repository Tree Tester",
    handle: `repotree${suffix}`,
    password: `${randomBytes(24).toString("base64url")}Aa1!`,
  };
  const org = `repo-tree-${suffix}`;
  const repo = "tree-fixture";
  const db = new pg.Client({ connectionString: browserDatabaseUrl() });
  let organizationCreated = false;
  let workDir = "";

  await page.goto("/login");
  await page.getByRole("button", { name: "Need an account? Register" }).click();
  await page.getByLabel("Email").fill(account.email);
  await page.getByLabel("Name").fill(account.name);
  await page.getByLabel("Handle").fill(account.handle);
  await page.getByLabel("Password", { exact: true }).fill(account.password);
  const registration = page.waitForResponse((response) => response.url().endsWith("/api/auth/register"));
  await page.getByRole("button", { name: "Create account" }).click();
  expect((await registration).ok()).toBe(true);

  try {
    const created = await page.request.post(`${baseURL}/api/repos`, {
      data: { orgSlug: org, name: repo, visibility: "public" },
    });
    expect(created.ok(), `repository setup returned HTTP ${created.status()}`).toBe(true);
    organizationCreated = true;
    const tokenResponse = await page.request.post(`${baseURL}/api/pats`, {
      data: { name: "repository-tree-browser-test", scopes: ["repo:read", "repo:write"] },
    });
    expect(tokenResponse.ok(), `token setup returned HTTP ${tokenResponse.status()}`).toBe(true);
    const token = (await tokenResponse.json() as { token: string }).token;

    workDir = await mkdtemp(path.join(tmpdir(), "forge-browser-repository-tree-"));
    const gitUrl = new URL(`/git/${org}/${repo}.git`, baseURL);
    gitUrl.username = account.handle;
    gitUrl.password = token;
    await exec("git", ["clone", gitUrl.toString(), workDir]);
    await exec("git", ["-C", workDir, "checkout", "-b", "main"]);
    await exec("git", ["-C", workDir, "config", "user.name", account.name]);
    await exec("git", ["-C", workDir, "config", "user.email", account.email]);
    await mkdir(path.join(workDir, "src", "nested"), { recursive: true });
    await writeFile(path.join(workDir, "README.md"), "# Accessible tree fixture\n");
    await writeFile(path.join(workDir, "src", "engine.ts"), 'export const branchVersion = "main";\n');
    await writeFile(path.join(workDir, "src", "nested", "settings.json"), "{}\n");
    await exec("git", ["-C", workDir, "add", "."]);
    await exec("git", ["-C", workDir, "commit", "-m", "Seed repository tree"]);
    await exec("git", ["-C", workDir, "push", "origin", "HEAD:main"]);
    await exec("git", ["-C", workDir, "checkout", "-b", "feature/accessibility"]);
    await writeFile(path.join(workDir, "src", "engine.ts"), 'export const branchVersion = "feature";\n');
    await writeFile(path.join(workDir, "src", "feature.ts"), "export const accessible = true;\n");
    await exec("git", ["-C", workDir, "add", "."]);
    await exec("git", ["-C", workDir, "commit", "-m", "Update feature branch tree"]);
    await exec("git", ["-C", workDir, "push", "origin", "HEAD:feature/accessibility"]);

    await page.goto(`/${org}/${repo}?ref=main`);
    const rootRegion = page.getByRole("region", { name: "Repository files on main" });
    const rootEntries = rootRegion.getByRole("list", { name: "Repository entries" });
    const sourceFolder = rootEntries.getByRole("link", { name: "Folder src" });
    await expect(sourceFolder).toBeVisible();
    await expect(rootEntries.getByRole("link", { name: "File README.md" })).toBeVisible();
    await sourceFolder.focus();
    await expect(sourceFolder).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(new RegExp(`/${org}/${repo}\\?ref=main&path=src$`));

    const sourceEntries = page.getByRole("region", { name: "Repository files on main" })
      .getByRole("list", { name: "Repository entries" });
    await expect(page.getByRole("navigation", { name: "File path" }).getByText("src", { exact: true }))
      .toHaveAttribute("aria-current", "page");
    await expect(sourceEntries.getByRole("link", { name: "Parent directory" })).toBeVisible();
    await expect(sourceEntries.getByRole("link", { name: "Folder nested" })).toBeVisible();
    const engineFile = sourceEntries.getByRole("link", { name: "File engine.ts" });
    await engineFile.focus();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(new RegExp(`/${org}/${repo}\\?ref=main&path=src%2Fengine.ts$`));
    const currentPath = page.getByRole("navigation", { name: "File path" }).locator('[aria-current="page"]');
    await expect(currentPath).toHaveText("engine.ts");
    await expect(page.locator(".file-code-highlighted")).toContainText('"main"');

    await page.getByRole("button", { name: "Select branch, current main" }).click();
    const branchSearch = page.getByRole("searchbox", { name: "Search branches" });
    await branchSearch.fill("feature/accessibility");
    await expect(page.getByRole("option", { name: "feature/accessibility" })).toBeVisible();
    await branchSearch.press("Enter");
    await expect(page).toHaveURL(new RegExp(`/${org}/${repo}\\?ref=feature%2Faccessibility&path=src%2Fengine.ts$`));
    await expect(page.getByRole("button", { name: "Select branch, current feature/accessibility" })).toBeVisible();
    await expect(currentPath).toHaveText("engine.ts");
    await expect(page.locator(".file-code-highlighted")).toContainText('"feature"');

    await page.goto(`/${org}/${repo}?ref=main&path=src/nested`);
    await expect(page.getByRole("link", { name: "Parent directory" })).toBeVisible();
    const parent = page.getByRole("link", { name: "Parent directory" });
    await parent.focus();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(new RegExp(`/${org}/${repo}\\?ref=main&path=src$`));
  } finally {
    if (workDir) await rm(workDir, { recursive: true, force: true }).catch(() => {});
    if (organizationCreated) {
      await db.connect();
      try {
        await db.query("DELETE FROM organizations WHERE slug = $1", [org]);
        await db.query("DELETE FROM users WHERE handle = $1", [account.handle]);
      } finally {
        await db.end();
      }
    }
  }
});
