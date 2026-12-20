import { createHmac, randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import pg from "pg";
import { expect, test, type BrowserContext, type Locator, type Page, type Request, type Route } from "@playwright/test";
import { browserDatabaseUrl } from "./database";

const exec = promisify(execFile);
const baseURL = process.env.FORGE_BROWSER_TEST_BASE_URL ?? "http://127.0.0.1:3100";
const owner = {
  email: "browser-owner@example.test",
  name: "Browser Owner",
  handle: "browserowner",
  password: `${randomBytes(24).toString("base64url")}Aa1!`,
};
const reviewer = {
  email: "browser-reviewer@example.test",
  name: "Browser Reviewer",
  handle: "browserreviewer",
  password: `${randomBytes(24).toString("base64url")}Aa1!`,
};
const org = "browser-org";
const repo = "browser-repo";
const sentinel = "forge-browser-search-sentinel";

let ownerPat = "";
let workDir = "";
let approvalScopeDir = "";
let browserSshKeyDir = "";
let reviewerContext: BrowserContext | null = null;

test.describe("Forge browser product flows", () => {
  test.describe.configure({ mode: "serial" });

  test("recovers from a root layout failure with an accessible retry", async ({ page }) => {
    await page.context().addCookies([{
      name: "forge-test-root-layout-error",
      value: "1",
      url: baseURL,
      httpOnly: false,
    }]);
    await page.goto("/");

    const heading = page.getByRole("heading", { name: "Forge could not start this page" });
    await expect(heading).toBeVisible();
    await expect(heading).toBeFocused();
    await expect(page.getByRole("link", { name: "Back to Forge" })).toHaveAttribute("href", "/");
    expect(await page.getByRole("alert").innerText()).not.toContain("test-only root layout failure");

    await page.evaluate(() => {
      document.cookie = "forge-test-root-layout-error=; Max-Age=0; Path=/";
    });
    await page.getByRole("button", { name: "Try again" }).click();
    await expect(page.getByRole("link", { name: "Sign in", exact: true })).toBeVisible();
  });

  test("offers recovery links and focus for missing organizations and repositories", async ({ page }) => {
    const response = await page.goto("/this-route-does-not-exist");
    expect(response?.status()).toBe(404);
    const heading = page.getByRole("heading", { name: "Page not found" });
    await expect(heading).toBeVisible();
    await expect(heading).toBeFocused();
    await expect(page.getByRole("link", { name: "Back to Forge" })).toHaveAttribute("href", "/");
    await expect(page.getByRole("link", { name: "Search Forge" })).toHaveAttribute("href", "/search");

    const missingOrganizationResponse = await page.goto("/missing-browser-organization");
    expect(missingOrganizationResponse?.status()).toBe(404);
    await expect(heading).toBeVisible();
    await expect(page.getByText("Organization not found")).toHaveCount(0);

    await page.goto("/this-route-does-not-exist/missing-repository");
    await expect(heading).toBeVisible();
    await expect(page.getByText("Organization not found")).toHaveCount(0);
    await expect(page.getByText("Repository not found")).toHaveCount(0);
  });

  test("registers, creates a repository, searches code, and recovers a 2FA account", async ({ page }) => {
    test.setTimeout(300_000);
    await register(page, owner);

    await page.goto("/new");
    await captureResponsiveUi(page, "new-repository");
    const orgSlugInput = page.getByLabel("Org slug");
    await orgSlugInput.fill("invalid/owner");
    expect(await orgSlugInput.evaluate((input) => (input as HTMLInputElement).validity.patternMismatch)).toBe(true);
    await orgSlugInput.fill(org);
    const repositoryNameInput = page.getByLabel("Repository name");
    await repositoryNameInput.fill("invalid/repository");
    expect(await repositoryNameInput.evaluate((input) => (input as HTMLInputElement).validity.patternMismatch)).toBe(true);
    await repositoryNameInput.fill(repo);
    await page.getByLabel("Org slug").fill(org);
    await page.getByLabel("Repository name").fill(repo);
    await page.getByLabel("Description").fill("Browser coverage repository");
    await page.getByRole("radio", { name: /Public/ }).check();
    await expect(page.locator(".new-repo-path-preview")).toContainText(`${org}/${repo}`);
    const newRepoEndpoint = "**/api/repos";
    await page.route(newRepoEndpoint, async (route) => route.fulfill({
      status: 409,
      contentType: "application/json",
      body: JSON.stringify({ error: "Repository name already exists. Try another name." }),
    }));
    await page.getByRole("button", { name: "Create repository" }).click();
    await expect(page.locator(".new-repo-error")).toHaveText("Repository name already exists. Try another name.");
    await expect(page.getByLabel("Repository name")).toHaveValue(repo);
    await page.unroute(newRepoEndpoint);
    const repositoryPath = `/${org}/${repo}`;
    const repositoryRscRoute = `**${repositoryPath}?_rsc=*`;
    let interruptedRepositoryRoute = false;
    await page.route(repositoryRscRoute, async (route) => {
      if (!interruptedRepositoryRoute && new URL(route.request().url()).searchParams.has("_rsc")) {
        interruptedRepositoryRoute = true;
        await route.abort();
      } else {
        await route.continue();
      }
    });
    let repositoryDocumentNavigations = 0;
    const trackRepositoryDocumentNavigation = (request: import("@playwright/test").Request) => {
      if (request.isNavigationRequest() && request.resourceType() === "document"
        && new URL(request.url()).pathname === repositoryPath) repositoryDocumentNavigations++;
    };
    page.on("request", trackRepositoryDocumentNavigation);
    await page.getByRole("button", { name: "Create repository" }).click();
    await expect(page).toHaveURL(new RegExp(`${org}/${repo}$`));
    await expect(page.getByText("Empty repository. Push your first commit:")).toBeVisible();
    page.off("request", trackRepositoryDocumentNavigation);
    expect(interruptedRepositoryRoute).toBe(true);
    expect(repositoryDocumentNavigations).toBe(1);
    await page.unroute(repositoryRscRoute);

    const abandonedRepo = "navigation-cancel-fixture";
    const abandonedPath = `/${org}/${abandonedRepo}`;
    await page.goto("/new");
    await page.getByLabel("Org slug").fill(org);
    await page.getByLabel("Repository name").fill(abandonedRepo);
    await page.evaluate(() => {
      const observed = window as Window & { __newRepoFallbackTimer?: number; __newRepoFallbackCleared?: boolean };
      const originalSetTimeout = window.setTimeout.bind(window);
      const originalClearTimeout = window.clearTimeout.bind(window);
      window.setTimeout = ((...args: Parameters<typeof window.setTimeout>) => {
        const timer = originalSetTimeout(...args);
        if (args[1] === 2_000) observed.__newRepoFallbackTimer = timer;
        return timer;
      }) as typeof window.setTimeout;
      window.clearTimeout = ((timer?: number) => {
        if (timer === observed.__newRepoFallbackTimer) observed.__newRepoFallbackCleared = true;
        originalClearTimeout(timer);
      }) as typeof window.clearTimeout;
    });
    let releaseAbandonedRoute: () => void = () => {};
    const abandonedRouteHeld = new Promise<void>((resolve) => { releaseAbandonedRoute = resolve; });
    let abandonedRscRequested = false;
    let resolveAbandonedRscRequest: () => void = () => {};
    const abandonedRscRequest = new Promise<void>((resolve) => { resolveAbandonedRscRequest = resolve; });
    const abandonedRscRoute = `**${abandonedPath}?_rsc=*`;
    await page.route(abandonedRscRoute, async (route) => {
      if (!new URL(route.request().url()).searchParams.has("_rsc")) {
        await route.continue();
        return;
      }
      abandonedRscRequested = true;
      resolveAbandonedRscRequest();
      await abandonedRouteHeld;
      await route.abort().catch(() => undefined);
    });
    let abandonedDocumentNavigations = 0;
    const countAbandonedDocumentNavigation = (request: import("@playwright/test").Request) => {
      if (request.isNavigationRequest() && request.resourceType() === "document"
        && new URL(request.url()).pathname === abandonedPath) abandonedDocumentNavigations++;
    };
    page.on("request", countAbandonedDocumentNavigation);
    await page.getByRole("button", { name: "Create repository" }).click();
    await abandonedRscRequest;
    const scheduledFallback = await page.evaluate(() => (window as Window & { __newRepoFallbackTimer?: number }).__newRepoFallbackTimer);
    expect(scheduledFallback).toBeDefined();
    await page.getByRole("link", { name: "Dashboard", exact: true }).click();
    await expect(page).toHaveURL(/\/$/);
    await expect.poll(() => page.evaluate(() => (window as Window & { __newRepoFallbackCleared?: boolean }).__newRepoFallbackCleared)).toBe(true);
    releaseAbandonedRoute();
    await page.unroute(abandonedRscRoute);
    await page.waitForTimeout(2_100);
    expect(abandonedRscRequested).toBe(true);
    expect(abandonedDocumentNavigations).toBe(0);
    await expect(page).toHaveURL(/\/$/);
    page.off("request", countAbandonedDocumentNavigation);
    const removeAbandonedRepo = await page.request.delete(`${baseURL}/api/orgs/${org}/repos/${abandonedRepo}`);
    expect(removeAbandonedRepo.ok()).toBe(true);

    const membersEndpoint = `**/api/orgs/${org}/members`;
    let failMemberList = true;
    const failMemberListOnce = async (route: Route) => {
      if (failMemberList) {
        failMemberList = false;
        await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "member service temporarily unavailable" }) });
      } else {
        await route.continue();
      }
    };
    await page.route(membersEndpoint, failMemberListOnce);
    await page.goto(`/${org}`);
    const membersPanel = page.getByRole("region", { name: "Members" });
    await expect(membersPanel.getByRole("alert")).toHaveText("member service temporarily unavailable");
    await membersPanel.getByRole("button", { name: "Retry loading members" }).click();
    await expect(membersPanel.getByText(`@${owner.handle}`)).toBeVisible();
    const newMemberHandle = membersPanel.getByRole("textbox", { name: "Member handle" });
    await newMemberHandle.fill("missing-browser-member");
    await membersPanel.getByRole("button", { name: "Add member" }).click();
    await expect(membersPanel.getByRole("alert")).toContainText("no user with handle \"missing-browser-member\"");
    await expect(newMemberHandle).toHaveValue("missing-browser-member");
    await page.unroute(membersEndpoint, failMemberListOnce);

    const tokenResponse = await page.context().request.post(`${baseURL}/api/pats`, {
      data: { name: "browser-git-seed", scopes: ["repo:read", "repo:write"] },
    });
    expect(tokenResponse.ok()).toBe(true);
    ownerPat = ((await tokenResponse.json()) as { token: string }).token;
    await seedDefaultBranch();
    await verifyRouteErrorRecovery(page, {
      table: "branches",
      route: `/${org}/${repo}`,
      title: "This repository page could not be loaded",
      description: "Your changes are safe.",
      assertRecovered: async () => expect(page.getByText("search-target.txt")).toBeVisible(),
    });
    await verifyRouteErrorRecovery(page, {
      table: "organizations",
      route: `/${org}`,
      title: "This page could not be loaded",
      description: "Something went wrong while loading this page.",
      assertRecovered: async () => {
        await expect(page.locator(".org-repository-list")).toBeVisible();
        await expect(page.getByRole("link", { name: new RegExp(repo) })).toBeVisible();
      },
    });
    await page.goto(`/${org}/${repo}`);
    await expect(page.getByText("search-target.txt")).toBeVisible();
    const fallbackCountBefore = await repositoryNavigationFallbackCount(page, "route_not_committed");
    const fallbackTelemetryResponse = page.waitForResponse((response) => (
      new URL(response.url()).pathname === "/internal/metrics/repository-navigation-fallback"
    ), { timeout: 5_000 });
    await page.evaluate(({ orgSlug, repoName }) => {
      window.dispatchEvent(new CustomEvent("forge:repo-navigation-started", {
        detail: { org: orgSlug, repo: repoName, href: `/${orgSlug}/${repoName}/pulls/1` },
      }));
    }, { orgSlug: org, repoName: repo });
    expect((await fallbackTelemetryResponse).status()).toBe(204);
    await expect(page).toHaveURL(new RegExp(`/${org}/${repo}/pulls/1$`));
    await expect.poll(() => repositoryNavigationFallbackCount(page, "route_not_committed")).toBe(fallbackCountBefore + 1);
    await page.goto(`/${org}/${repo}`);
    await expect(page.getByText("search-target.txt")).toBeVisible();
    await expect(page.locator(".latest-commit-summary")).toContainText("Add browser project overview");
    await expect(page.getByRole("navigation", { name: "Repository navigation" }).getByRole("link"))
      .toHaveText(["Code", "Issues", "Pull requests", "Commits", "Branches", "Releases", "Ask AI", "Settings"]);
    await expect(page.getByRole("link", { name: "History" })).toHaveAttribute("href", `/${org}/${repo}/commits`);
    const searchTargetRow = page.locator(".file-tree-row").filter({ hasText: "search-target.txt" });
    await expect(searchTargetRow.locator(".file-tree-commit")).toHaveText("Seed browser search content");
    await expect(searchTargetRow.locator(".file-tree-date")).toHaveCount(1);
    await expect(page.locator(".file-tree-row").filter({ hasText: "src" }).locator(".file-tree-commit"))
      .toHaveText("Seed browser search content");
    const commitAndFilePositions = await page.locator(".latest-commit-summary").evaluate((summary) => ({
      summaryTop: summary.getBoundingClientRect().top,
      fileTop: document.querySelector(".file-tree-row")?.getBoundingClientRect().top ?? Number.POSITIVE_INFINITY,
    }));
    expect(commitAndFilePositions.summaryTop).toBeLessThan(commitAndFilePositions.fileTop);
    await page.locator(".code-menu > summary").click();
    await expect(page.getByLabel("HTTPS clone URL")).toHaveValue(new RegExp(`/git/${org}/${repo}\\.git$`));
    await page.locator(".code-menu > summary").click();
    // A 640 CSS-pixel viewport matches the content width of a 1280px display at 200% zoom.
    await page.setViewportSize({ width: 640, height: 900 });
    const zoomedPaletteTrigger = page.getByRole("button", { name: "Open command palette" });
    await zoomedPaletteTrigger.focus();
    await page.keyboard.press("Control+k");
    const zoomedPalette = page.getByRole("dialog", { name: "Command palette" });
    await expect(zoomedPalette).toBeVisible();
    const zoomedPaletteBounds = await zoomedPalette.evaluate((element) => {
      const rect = element.getBoundingClientRect();
      return { left: rect.left, right: rect.right, scrollWidth: element.scrollWidth, clientWidth: element.clientWidth };
    });
    expect(zoomedPaletteBounds.left).toBeGreaterThanOrEqual(0);
    expect(zoomedPaletteBounds.right).toBeLessThanOrEqual(640);
    expect(zoomedPaletteBounds.scrollWidth).toBeLessThanOrEqual(zoomedPaletteBounds.clientWidth + 1);
    const zoomedPaletteInput = page.getByPlaceholder(/Jump to/);
    await expect(zoomedPaletteInput).toBeFocused();
    await zoomedPaletteInput.fill(repo);
    await expect(page.getByRole("option", { name: new RegExp(`^${org}/${repo}`) })).toBeVisible();
    await zoomedPaletteInput.press("ArrowDown");
    await expect(zoomedPaletteInput).toHaveAttribute("aria-activedescendant");
    await zoomedPaletteInput.press("Escape");
    await expect(zoomedPaletteTrigger).toBeFocused();

    await page.setViewportSize({ width: 320, height: 812 });
    await page.getByRole("button", { name: "Find file" }).click();
    const fileFinderDialog = page.getByRole("dialog", { name: "Find a file" });
    const mobileFileFinderBounds = await fileFinderDialog.evaluate((element) => {
      const rect = element.getBoundingClientRect();
      return { left: rect.left, right: rect.right, width: rect.width, scrollWidth: element.scrollWidth, clientWidth: element.clientWidth };
    });
    expect(mobileFileFinderBounds.left).toBeGreaterThanOrEqual(0);
    expect(mobileFileFinderBounds.right).toBeLessThanOrEqual(320);
    expect(mobileFileFinderBounds.scrollWidth).toBeLessThanOrEqual(mobileFileFinderBounds.clientWidth + 1);
    const fileSearch = page.getByRole("combobox", { name: "Search repository files" });
    await fileSearch.fill("src");
    const folderResult = page.getByRole("option", { name: "Folder src" });
    await expect(folderResult).toBeVisible();
    await expect(fileSearch).toHaveAttribute("aria-autocomplete", "list");
    await expect(fileSearch).toHaveAttribute("aria-expanded", "true");
    await expect(fileSearch).toHaveAttribute("aria-controls", "file-finder-results");
    await expect(folderResult).toHaveAttribute("tabindex", "-1");
    await expect(page.getByRole("listbox", { name: "Matching files and folders" }).locator("p")).toHaveCount(0);
    const activeDescendantId = await fileSearch.getAttribute("aria-activedescendant");
    if (!activeDescendantId) throw new Error("The active file result must be exposed through aria-activedescendant.");
    const activeOption = page.locator(`#${activeDescendantId}`);
    await expect(activeOption).toHaveAttribute("role", "option");
    await expect(activeOption).toHaveAttribute("aria-selected", "true");
    const closeFileFinder = page.getByRole("button", { name: "Close file search" });
    await fileSearch.press("Tab");
    await expect(closeFileFinder).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(fileSearch).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await expect(closeFileFinder).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(fileSearch).toBeFocused();
    await fileSearch.press("ArrowDown");
    const selectedOption = page.getByRole("option", { selected: true });
    await expect(selectedOption).toHaveCount(1);
    const selectedOptionId = await selectedOption.getAttribute("id");
    if (!selectedOptionId) throw new Error("The selected file result must have an id for aria-activedescendant.");
    await expect(fileSearch).toHaveAttribute("aria-activedescendant", selectedOptionId);
    await fileSearch.press("ArrowUp");
    await expect(folderResult).toHaveAttribute("aria-selected", "true");
    await expectClientRouteTransition(
      page,
      folderResult,
      (url) => url.pathname === `/${org}/${repo}` && url.searchParams.get("path") === "src" && url.searchParams.has("_rsc"),
      async () => {
        await expect(page).toHaveURL(new RegExp(`/${org}/${repo}\\?ref=main&path=src$`));
        await expect(page.getByRole("navigation", { name: "File path" })).toContainText("src");
      },
      async () => { await fileSearch.press("Enter"); },
    );
    await expect(fileFinderDialog).toHaveCount(0);
    const fileFinderTrigger = page.getByRole("button", { name: "Find file" });
    const finderFocusState = await page.evaluate(() => ({
      url: `${window.location.pathname}${window.location.search}`,
      intent: sessionStorage.getItem(`forge:file-finder-focus:${location.pathname.split("/")[1]}/${location.pathname.split("/")[2]}`),
      activeElement: document.activeElement?.outerHTML.slice(0, 160) ?? null,
    }));
    await expect(fileFinderTrigger, JSON.stringify(finderFocusState)).toBeFocused();

    const failFileSearch = async (route: Route) => {
      const url = new URL(route.request().url());
      if (url.pathname === `/api/${org}/${repo}/files` && url.searchParams.get("q") === "network-failure") {
        await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "temporary search failure" }) });
      } else {
        await route.continue();
      }
    };
    await page.route("**/*", failFileSearch);
    await fileFinderTrigger.click();
    const retryableFileSearch = page.getByRole("combobox", { name: "Search repository files" });
    await retryableFileSearch.fill("network-failure");
    await expect(page.getByRole("dialog", { name: "Find a file" }).getByRole("alert"))
      .toHaveText("Could not search files. Try again.");
    await expect(retryableFileSearch).toBeFocused();
    await retryableFileSearch.press("Escape");
    await expect(page.getByRole("dialog", { name: "Find a file" })).toHaveCount(0);
    await expect(fileFinderTrigger).toBeFocused();
    await page.unroute("**/*", failFileSearch);

    // A 640 CSS-pixel viewport matches the content width of a 1280px display at 200% zoom.
    await page.setViewportSize({ width: 640, height: 900 });
    await fileFinderTrigger.click();
    const zoomedFileFinderBounds = await fileFinderDialog.evaluate((element) => {
      const rect = element.getBoundingClientRect();
      return { left: rect.left, right: rect.right, scrollWidth: element.scrollWidth, clientWidth: element.clientWidth };
    });
    expect(zoomedFileFinderBounds.left).toBeGreaterThanOrEqual(0);
    expect(zoomedFileFinderBounds.right).toBeLessThanOrEqual(640);
    expect(zoomedFileFinderBounds.scrollWidth).toBeLessThanOrEqual(zoomedFileFinderBounds.clientWidth + 1);
    const zoomedFileSearch = page.getByRole("combobox", { name: "Search repository files" });
    await expect(zoomedFileSearch).toBeFocused();
    await zoomedFileSearch.fill("search-target");
    await expect(page.getByRole("option", { name: "File search-target.txt" })).toBeVisible();
    await zoomedFileSearch.press("ArrowDown");
    await expect(page.getByRole("option", { selected: true })).toBeVisible();
    await zoomedFileSearch.press("Escape");
    await expect(fileFinderDialog).toHaveCount(0);
    await expect(fileFinderTrigger).toBeFocused();
    await page.setViewportSize({ width: 1280, height: 900 });

    await expectClientHistoryNavigation(page, "back", async () => {
      await expect(page).toHaveURL(new RegExp(`/${org}/${repo}$`));
      await expect(page.locator(".file-tree-row").filter({ hasText: "search-target.txt" })).toBeVisible();
    });
    await expectClientHistoryNavigation(page, "forward", async () => {
      await expect(page).toHaveURL(new RegExp(`/${org}/${repo}\\?ref=main&path=src$`));
      await expect(page.getByRole("navigation", { name: "File path" })).toContainText("src");
    });

    await page.goto(repositoryPath);
    let releaseFirstFinderRoute: () => void = () => {};
    const firstFinderRouteHeld = new Promise<void>((resolve) => { releaseFirstFinderRoute = resolve; });
    let firstFinderRouteRequested = false;
    let resolveFirstFinderRoute: () => void = () => {};
    const firstFinderRequest = new Promise<void>((resolve) => { resolveFirstFinderRoute = resolve; });
    let secondFinderRouteRequested = false;
    let resolveSecondFinderRoute: () => void = () => {};
    const secondFinderRequest = new Promise<void>((resolve) => { resolveSecondFinderRoute = resolve; });
    const rapidFinderRoute = `**${repositoryPath}?*`;
    await page.route(rapidFinderRoute, async (route) => {
      const url = new URL(route.request().url());
      if (!url.searchParams.has("_rsc")) {
        await route.continue();
        return;
      }
      const selectedPath = url.searchParams.get("path");
      if (selectedPath === "src" && !firstFinderRouteRequested) {
        firstFinderRouteRequested = true;
        resolveFirstFinderRoute();
        await firstFinderRouteHeld;
        await route.continue().catch(() => undefined);
      } else if (selectedPath === "search-target.txt") {
        secondFinderRouteRequested = true;
        resolveSecondFinderRoute();
        await route.continue();
      } else {
        await route.continue();
      }
    });
    try {
      await page.getByRole("button", { name: "Find file" }).click();
      const rapidSearch = page.getByRole("combobox", { name: "Search repository files" });
      await rapidSearch.fill("s");
      const rapidFolder = page.getByRole("option", { name: "Folder src" });
      await expect(rapidFolder).toBeVisible();
      await rapidFolder.dispatchEvent("click");
      await firstFinderRequest;
      await rapidSearch.fill("search-target");
      const rapidFile = page.getByRole("option", { name: "File search-target.txt" });
      await expect(rapidFile).toBeVisible();
      await rapidFile.click();
      await secondFinderRequest;
      await expect(page).toHaveURL(new RegExp(`/${org}/${repo}\\?ref=main&path=search-target.txt$`));
      await expect(page.getByText("A stable browser test result for semantic search.")).toBeVisible();
      releaseFirstFinderRoute();
      await expect(page.getByRole("button", { name: "Find file" })).toBeFocused();
      expect(firstFinderRouteRequested).toBe(true);
      expect(secondFinderRouteRequested).toBe(true);
    } finally {
      releaseFirstFinderRoute();
      await page.unroute(rapidFinderRoute);
    }

    await page.goto(repositoryPath);
    let releaseUnmountedFinderRoute: () => void = () => {};
    const unmountedFinderRouteHeld = new Promise<void>((resolve) => { releaseUnmountedFinderRoute = resolve; });
    let unmountedFinderRouteRequested = false;
    let resolveUnmountedFinderRoute: () => void = () => {};
    const unmountedFinderRequest = new Promise<void>((resolve) => { resolveUnmountedFinderRoute = resolve; });
    const unmountedFinderRoute = `**${repositoryPath}?*`;
    await page.route(unmountedFinderRoute, async (route) => {
      const url = new URL(route.request().url());
      if (url.searchParams.has("_rsc") && url.searchParams.get("path") === "README.md") {
        unmountedFinderRouteRequested = true;
        resolveUnmountedFinderRoute();
        await unmountedFinderRouteHeld;
        await route.continue().catch(() => undefined);
        return;
      }
      await route.continue();
    });
    try {
      await page.getByRole("button", { name: "Find file" }).click();
      const unmountSearch = page.getByRole("combobox", { name: "Search repository files" });
      await unmountSearch.fill("README");
      const unmountFile = page.getByRole("option", { name: "File README.md" });
      await expect(unmountFile).toBeVisible();
      await unmountFile.dispatchEvent("click");
      await unmountedFinderRequest;
      await page.goto("/");
      expect(await page.evaluate(({ orgSlug, repoName }) => sessionStorage.getItem(`forge:file-finder-focus:${orgSlug}/${repoName}`), {
        orgSlug: org,
        repoName: repo,
      })).toBeNull();
      releaseUnmountedFinderRoute();
      await page.goto(repositoryPath);
      await expect(page.getByRole("button", { name: "Find file" })).not.toBeFocused();
      expect(unmountedFinderRouteRequested).toBe(true);
    } finally {
      releaseUnmountedFinderRoute();
      await page.unroute(unmountedFinderRoute);
    }

    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.evaluate(({ orgSlug, repoName }) => {
      window.dispatchEvent(new CustomEvent("forge:repo-navigation-started", { detail: { org: orgSlug, repo: repoName } }));
    }, { orgSlug: org, repoName: repo });
    const navigationProgress = page.locator('.repo-navigation-progress[aria-label="Loading repository"]');
    const loadingStatus = page.getByRole("status", { name: "Loading repository" });
    await expect(navigationProgress).toBeVisible();
    await expect(navigationProgress).toHaveAttribute("aria-busy", "true");
    await expect(loadingStatus).toHaveAttribute("aria-live", "polite");
    await expect(loadingStatus).toHaveAttribute("aria-atomic", "true");
    await expect(loadingStatus).toHaveText("Loading repository…");
    await expect(navigationProgress.locator(".repo-navigation-progress-bar")).toHaveCSS("animation-name", "none");
    await page.waitForTimeout(15_100);
    await expect(navigationProgress).toBeHidden();
    await expect(navigationProgress).toHaveAttribute("aria-busy", "false");
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.evaluate(() => {
      const hashLink = document.createElement("a");
      hashLink.href = `${window.location.pathname}${window.location.search}#repository-heading`;
      document.body.append(hashLink);
      hashLink.click();
      hashLink.remove();
    });
    await expect(navigationProgress).toBeHidden();

    await page.goto(`/${org}/${repo}/commits`);
    await expect(page.getByRole("heading", { name: "Commit history" })).toBeVisible();
    const overviewCommit = page.locator(".commit-list-row").filter({ hasText: "Add browser project overview" });
    await expect(overviewCommit).toBeVisible();
    const commitHref = await overviewCommit.getAttribute("href");
    if (!commitHref) throw new Error("The commit history row must link to its commit detail.");
    const commitPath = new URL(commitHref, baseURL).pathname;
    await expectClientRouteTransition(
      page,
      overviewCommit,
      (url) => url.pathname === commitPath && url.searchParams.has("_rsc"),
      async () => {
        await expect(page.getByRole("heading", { name: "Add browser project overview" })).toBeVisible();
        await expect(page.getByText("README.md", { exact: true })).toBeVisible();
      },
    );
    const parentCommit = page.locator(`a[href^="/${org}/${repo}/commits/"]`).first();
    const parentHref = await parentCommit.getAttribute("href");
    if (!parentHref) throw new Error("The commit detail must link to its parent commit.");
    await expectClientRouteTransition(
      page,
      parentCommit,
      (url) => url.pathname === new URL(parentHref, baseURL).pathname && url.searchParams.has("_rsc"),
      async () => await expect(page.getByRole("heading", { name: "Seed browser search content" })).toBeVisible(),
    );
    await expectClientHistoryNavigation(page, "back", async () => {
      await expect(page.getByRole("heading", { name: "Add browser project overview" })).toBeVisible();
    });
    await expectClientHistoryNavigation(page, "forward", async () => {
      await expect(page.getByRole("heading", { name: "Seed browser search content" })).toBeVisible();
    });
    await expectClientHistoryNavigation(page, "back", async () => {
      await expect(page.getByRole("heading", { name: "Add browser project overview" })).toBeVisible();
    });
    await expectClientHistoryNavigation(page, "back", async () => {
      await expect(page).toHaveURL(new RegExp(`/${org}/${repo}/commits$`));
      await expect(page.getByRole("heading", { name: "Commit history" })).toBeVisible();
      await expect(page.locator(".commit-list-row").filter({ hasText: "Seed browser search content" })).toBeVisible();
    });

    await page.goto(`/${org}/${repo}?ref=main&path=README.md`);
    const blameLink = page.getByRole("link", { name: "Blame" });
    await expectClientRouteTransition(
      page,
      blameLink,
      (url) => url.pathname === `/${org}/${repo}/blame/README.md` && url.searchParams.get("ref") === "main" && url.searchParams.has("_rsc"),
      async () => {
        await expect(page.getByRole("heading", { name: "Blame" })).toBeVisible();
        await expect(page.getByText("A repository for browser coverage.", { exact: true })).toBeVisible();
      },
    );

    await page.goto(`/${org}/${repo}/branches`);
    await expect(page.locator(".branch-list-row")).toContainText("main");
    await page.goto(`/${org}/${repo}?ref=main&path=src`);
    await expect(page.getByRole("navigation", { name: "File path" })).toContainText("src");
    await expect(page.locator(".file-tree-row").filter({ hasText: "engine.ts" }).locator(".file-tree-commit"))
      .toHaveText("Seed browser search content");

    const settingsLoadCounts = { keys: 0, pats: 0, twoFactor: 0 };
    let failInitialKeysLoad = true;
    await page.route("**/api/keys", async (route) => {
      if (route.request().method() === "GET") {
        settingsLoadCounts.keys += 1;
        if (failInitialKeysLoad) {
          failInitialKeysLoad = false;
          await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "key service temporarily unavailable" }) });
          return;
        }
      }
      await route.continue();
    });
    await page.route("**/api/pats", async (route) => {
      if (route.request().method() === "GET") settingsLoadCounts.pats += 1;
      await route.continue();
    });
    await page.route("**/api/2fa", async (route) => {
      if (route.request().method() === "GET") settingsLoadCounts.twoFactor += 1;
      await route.continue();
    });
    await page.goto("/settings");
    await expect(page.locator("p[role=alert]")).toHaveText("Could not load account settings (503).");
    await expect(page.getByRole("button", { name: "Try again" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "SSH keys" })).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Personal access tokens" })).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Two-factor authentication" })).toHaveCount(0);
    expect(settingsLoadCounts).toEqual({ keys: 1, pats: 1, twoFactor: 1 });
    await page.getByRole("button", { name: "Try again" }).click();
    await expect(page.getByRole("heading", { name: "Two-factor authentication" })).toBeVisible();
    await expect(page.getByText("No SSH keys added")).toBeVisible();
    await expect(page.getByText("browser-git-seed", { exact: true })).toBeVisible();
    await expect(page.getByText("Not enabled", { exact: true })).toBeVisible();
    expect(settingsLoadCounts).toEqual({ keys: 2, pats: 2, twoFactor: 2 });
    await page.unroute("**/api/keys");
    await page.unroute("**/api/pats");
    await page.unroute("**/api/2fa");
    await captureResponsiveUi(page, "account-settings");
    await page.getByRole("button", { name: "Enable 2FA" }).click();
    const twoFactorSection = page.getByRole("heading", { name: "Two-factor authentication" }).locator("xpath=../../..");
    const secret = (await twoFactorSection.locator(".account-settings-secret code").textContent())?.trim() ?? "";
    expect(secret).toMatch(/^[A-Z2-7]{16,}$/);
    await page.getByLabel("Authenticator code to confirm setup").fill(totp(secret, -1));
    await page.getByRole("button", { name: "Confirm & enable" }).click();
    await expect(page.getByText("Two-factor authentication is now enabled.")).toBeVisible();
    await expect(twoFactorSection.locator(".account-settings-recovery-codes > code")).toHaveCount(8);
    let recoveryCodes = (await twoFactorSection.locator(".account-settings-recovery-codes > code").allTextContents()).map((value) => value.trim());
    expect(recoveryCodes[0]).toMatch(/^[a-f\d]{4}-[a-f\d]{4}$/i);
    await page.getByRole("button", { name: "Done" }).click();

    await page.getByRole("button", { name: "Regenerate recovery codes" }).click();
    const recoveryRotationCode = totp(secret);
    await page.getByLabel("Authenticator code to regenerate recovery codes").fill(recoveryRotationCode);
    await page.getByRole("button", { name: "Regenerate codes" }).click();
    await expect(page.getByText("Recovery codes were regenerated.")).toBeVisible();
    const originalRecoveryCodes = recoveryCodes;
    recoveryCodes = (await twoFactorSection.locator(".account-settings-recovery-codes > code").allTextContents()).map((value) => value.trim());
    expect(recoveryCodes).toHaveLength(8);
    expect(recoveryCodes).not.toEqual(originalRecoveryCodes);
    const replayedRotation = await page.context().request.post(`${baseURL}/api/2fa`, {
      data: { action: "rotate-recovery-codes", code: recoveryRotationCode },
    });
    expect(replayedRotation.status()).toBe(400);
    expect(await replayedRotation.json()).toMatchObject({ error: "invalid code" });
    const revokedCodeResponse = await page.context().request.post(`${baseURL}/api/2fa`, {
      data: { action: "disable", recoveryCode: originalRecoveryCodes[0] },
    });
    expect(revokedCodeResponse.status()).toBe(400);
    expect(await revokedCodeResponse.json()).toMatchObject({ error: "invalid recovery code" });
    await page.getByRole("button", { name: "Done" }).click();

    await page.route("**/api/2fa", async (route) => {
      if (route.request().method() === "POST") {
        await route.fulfill({ status: 401, contentType: "application/json", body: JSON.stringify({ error: "session expired" }) });
      } else {
        await route.continue();
      }
    });
    await page.getByRole("button", { name: "Regenerate recovery codes" }).click();
    await page.getByLabel("Authenticator code to regenerate recovery codes").fill(totp(secret));
    await page.getByRole("button", { name: "Regenerate codes" }).click();
    await expect(page.getByText("Your session ended. Sign in again to continue managing your account.")).toBeVisible();
    await page.context().request.post(`${baseURL}/api/auth/logout`);
    await page.unroute("**/api/2fa");
    await page.goto("/login?next=%2Fsettings");
    await page.getByLabel("Email").fill(owner.email);
    await page.getByLabel("Password", { exact: true }).fill(owner.password);
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page.getByRole("heading", { name: "Two-factor code" })).toBeVisible();
    await expect.poll(() => totp(secret), { timeout: 40_000, intervals: [500] }).not.toBe(recoveryRotationCode);
    await page.getByLabel("6-digit code from your authenticator").fill(totp(secret));
    await page.getByRole("button", { name: "Verify" }).click();
    await expect(page).toHaveURL(`${baseURL}/settings`);
    await expect(page.getByRole("button", { name: "Regenerate recovery codes" })).toBeVisible();

    await expect(page.getByRole("heading", { name: "Account settings" })).toBeVisible();
    await page.getByLabel("Title", { exact: true }).fill("Browser test laptop");
    await page.getByLabel("Public key").fill("not an SSH public key");
    await page.getByRole("button", { name: "Add SSH key" }).click();
    await expect(page.locator(".account-settings-error")).toHaveText("not a valid SSH public key");
    await expect(page.getByLabel("Public key")).toHaveValue("not an SSH public key");
    browserSshKeyDir = await mkdtemp(path.join(tmpdir(), "forge-browser-ssh-key-"));
    const sshPrivateKey = path.join(browserSshKeyDir, "id_ed25519");
    await exec("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", sshPrivateKey, "-C", "browser@example.test"]);
    const sshPublicKey = (await readFile(`${sshPrivateKey}.pub`, "utf8")).trim();
    await page.getByLabel("Public key").fill(sshPublicKey);
    await page.getByRole("button", { name: "Add SSH key" }).click();
    await expect(page.locator(".account-settings-row-main").filter({ hasText: "Browser test laptop" })).toContainText("SHA256:");
    const sshPort = Number(process.env.FORGE_BROWSER_SSH_PORT);
    expect(Number.isInteger(sshPort) && sshPort > 0).toBe(true);
    const cloneDir = await mkdtemp(path.join(tmpdir(), "forge-browser-ssh-clone-"));
    try {
      const sshCommand = [
        "ssh -F /dev/null",
        `-i "${sshPrivateKey}"`,
        `-p ${sshPort}`,
        "-o BatchMode=yes",
        "-o StrictHostKeyChecking=no",
        "-o UserKnownHostsFile=/dev/null",
      ].join(" ");
      await exec("git", ["clone", `ssh://git@127.0.0.1:${sshPort}/${org}/${repo}.git`, cloneDir], {
        env: { ...process.env, GIT_SSH_COMMAND: sshCommand },
      });
      const clonedCommit = await exec("git", ["-C", cloneDir, "log", "-1", "--format=%s"]);
      expect(clonedCommit.stdout.trim()).toBe("Add browser project overview");
    } finally {
      await rm(cloneDir, { recursive: true, force: true });
    }

    await page.getByLabel("Token name").fill("Browser read-only token");
    await page.getByLabel("Repository access").selectOption("read");
    await page.getByRole("button", { name: "Generate token" }).click();
    const tokenCreated = page.locator(".account-settings-token-created");
    await expect(tokenCreated.getByText("Token created")).toBeVisible();
    const readOnlyPat = (await tokenCreated.locator("code").textContent())?.trim() ?? "";
    expect(readOnlyPat).toMatch(/^forge_pat_[A-Za-z0-9_-]{32}$/);
    const readOnlyTokenRow = page.locator(".account-settings-token-row").filter({ hasText: "Browser read-only token" });
    await expect(readOnlyTokenRow.getByText("Repository read", { exact: true })).toBeVisible();
    await expect(readOnlyTokenRow.getByText("Repository write", { exact: true })).toHaveCount(0);
    await expect(page.getByText("Copy it now. Forge will only show the full token once.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Copy token" })).toBeVisible();

    const privateRepo = await page.context().request.post(`${baseURL}/api/repos`, {
      data: { orgSlug: org, name: "pat-private", visibility: "private" },
    });
    expect(privateRepo.ok(), `private PAT fixture repo creation returned HTTP ${privateRepo.status()}`).toBe(true);
    const privateGitInfo = `${baseURL}/git/${org}/pat-private.git/info/refs?service=git-upload-pack`;
    expect((await page.context().request.get(privateGitInfo)).status()).toBe(401);
    const patAuthorization = `Basic ${Buffer.from(`${owner.handle}:${readOnlyPat}`).toString("base64")}`;
    expect((await page.context().request.get(privateGitInfo, { headers: { Authorization: patAuthorization } })).status()).toBe(200);

    await page.goto("/");
    await page.goto("/settings");
    await expect(page.getByRole("heading", { name: "Account settings" })).toBeVisible();
    await expect(page.locator(".account-settings-token-created")).toHaveCount(0);
    await expect(page.getByText(readOnlyPat, { exact: true })).toHaveCount(0);

    page.once("dialog", (dialog) => dialog.accept());
    await readOnlyTokenRow.getByRole("button", { name: "Revoke" }).click();
    await expect(readOnlyTokenRow).toHaveCount(0);
    expect((await page.context().request.get(privateGitInfo, { headers: { Authorization: patAuthorization } })).status()).toBe(401);
    const sshKeyRow = page.locator(".account-settings-row").filter({ hasText: "Browser test laptop" });
    page.once("dialog", (dialog) => dialog.accept());
    await sshKeyRow.getByRole("button", { name: "Remove" }).click();
    await expect(sshKeyRow).toHaveCount(0);

    await page.getByRole("button", { name: `Account menu for ${owner.name}` }).click();
    await page.getByRole("button", { name: "Sign out", exact: true }).click();
    await expect(page).toHaveURL(/\/login$/);
    await page.goto("/login?next=%2Fsearch");
    await page.getByLabel("Email").fill(owner.email);
    await page.getByLabel("Password", { exact: true }).fill(owner.password);
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page.getByRole("heading", { name: "Two-factor code" })).toBeVisible();
    await page.getByRole("button", { name: "Use a recovery code instead" }).click();
    await page.getByLabel("Recovery code (one of the codes shown at enrollment)").fill(recoveryCodes[0]!);
    await page.getByRole("button", { name: "Verify" }).click();
    await expect(page).toHaveURL(`${baseURL}/search`);

    await page.goto("/settings");
    await page.getByRole("button", { name: "Lost access? Use a recovery code" }).click();
    const disableRecoveryInput = page.getByLabel("Recovery code to disable two-factor authentication");
    await disableRecoveryInput.fill(recoveryCodes[0]!);
    await page.getByRole("button", { name: "Disable" }).click();
    await expect(page.locator(".account-settings-error")).toHaveText("invalid recovery code");
    await disableRecoveryInput.fill(recoveryCodes[1]!);
    await page.getByRole("button", { name: "Disable" }).click();
    await expect(page.getByText("Not enabled", { exact: true })).toBeVisible();

    await expect.poll(async () => {
      const response = await page.context().request.get(`${baseURL}/api/${org}/${repo}/index?branch=main`);
      if (!response.ok()) return `http-${response.status()}`;
      return ((await response.json()) as { status: string }).status;
    }, { timeout: 60_000, intervals: [500, 1000, 2000] }).toBe("ready");

    await verifySemanticIndexRecovery(page);
    await verifySemanticBranchLoadRecovery(page);

    await page.goto("/search");
    await captureResponsiveUi(page, "search");
    await expect(page.getByRole("heading", { name: "Search code" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Start with a question or a phrase" })).toBeVisible();
    let failKeyboardSearch = true;
    let failLiteralSearch = true;
    let failInvalidRegex = true;
    let releaseLoadingSearch: () => void = () => {};
    let resolveLoadingSearchRequest: (() => void) | null = null;
    const loadingSearchRequest = new Promise<void>((resolve) => { resolveLoadingSearchRequest = resolve; });
    await page.route("**/api/search", async (route) => {
      const body = route.request().postDataJSON() as { q?: string; mode?: string; regex?: boolean };
      if (body.q === "semantic loading query") {
        resolveLoadingSearchRequest?.();
        await new Promise<void>((resolve) => { releaseLoadingSearch = resolve; });
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ results: [], mode: "semantic", embeddingModel: "browser-test", scanned: 0 }),
        });
      } else if (body.q === "invalid semantic query") {
        await route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ error: "query failed validation" }) });
      } else if (body.q === "keyboard error query" && failKeyboardSearch) {
        failKeyboardSearch = false;
        await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "embedding provider temporarily unavailable" }) });
      } else if (body.q === "literal error query" && failLiteralSearch) {
        failLiteralSearch = false;
        await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "literal search temporarily unavailable" }) });
      } else if (body.q === "invalid regex query" && body.regex && failInvalidRegex) {
        failInvalidRegex = false;
        await route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ error: "invalid regular expression" }) });
      } else if (body.mode === "literal") {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ matches: [], scannedRepos: 4, hasMoreRepos: false, nextRepoCursor: null }),
        });
      } else {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ results: [], mode: "semantic", embeddingModel: "browser-test", scanned: 0 }),
        });
      }
    });
    const searchQuery = page.getByRole("textbox", { name: "Search code" });
    const searchSubmit = page.getByRole("button", { name: "Search", exact: true });
    await searchQuery.fill("semantic loading query");
    await searchSubmit.click();
    await loadingSearchRequest;
    await expect(page.getByRole("button", { name: "Searching…" })).toBeDisabled();
    await expect(page.getByRole("status", { name: "Search in progress" })).toHaveAttribute("aria-busy", "true");
    await expect(searchQuery).toHaveValue("semantic loading query");
    releaseLoadingSearch();
    await expect(page.getByRole("heading", { name: "No matching code found" })).toBeVisible();

    await searchQuery.fill("invalid semantic query");
    await searchSubmit.click();
    await expect(page.locator(".search-error")).toContainText("query failed validation");
    await expect(searchQuery).toHaveValue("invalid semantic query");
    await expect(page.getByRole("button", { name: "Semantic", pressed: true })).toBeVisible();

    await searchQuery.fill("keyboard empty query");
    await searchQuery.press("Enter");
    await expect(page.getByRole("heading", { name: "No matching code found" })).toBeVisible();
    await searchQuery.fill("keyboard error query");
    await searchQuery.press("Enter");
    await expect(page.locator(".search-error")).toContainText("embedding provider temporarily unavailable");
    await expect(searchQuery).toHaveValue("keyboard error query");
    await expect(page.getByRole("button", { name: "Semantic", pressed: true })).toBeVisible();
    await searchQuery.press("Enter");
    await expect(page.locator(".search-error")).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "No matching code found" })).toBeVisible();

    await page.getByRole("button", { name: "Literal / regex" }).click();
    await expect(page.getByRole("button", { name: "Literal / regex", pressed: true })).toBeVisible();
    await expect(searchQuery).toHaveValue("keyboard error query");
    await searchQuery.fill("literal error query");
    await searchSubmit.click();
    await expect(page.locator(".search-error")).toContainText("literal search temporarily unavailable");
    await expect(searchQuery).toHaveValue("literal error query");
    await expect(page.getByRole("button", { name: "Literal / regex", pressed: true })).toBeVisible();
    await expect(page.getByLabel("Use regular expression")).not.toBeChecked();
    await searchSubmit.click();
    await expect(page.locator(".search-error")).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "No matches on the current branch" })).toBeVisible();

    await page.getByLabel("Use regular expression").check();
    await searchQuery.fill("invalid regex query");
    await searchSubmit.click();
    await expect(page.locator(".search-error")).toContainText("invalid regular expression");
    await expect(searchQuery).toHaveValue("invalid regex query");
    await expect(page.getByLabel("Use regular expression")).toBeChecked();
    await searchSubmit.click();
    await expect(page.locator(".search-error")).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "No matches on the current branch" })).toBeVisible();
    await page.unroute("**/api/search");
    await page.getByRole("button", { name: "Semantic" }).click();
    await searchQuery.fill("rate limiting logic");
    await expect(page.getByLabel("Search code")).toHaveValue("rate limiting logic");
    await page.getByPlaceholder(/rate limiting logic/).fill(sentinel);
    await page.getByRole("button", { name: "Search", exact: true }).click();
    await expect(page.locator("pre").filter({ hasText: sentinel })).toBeVisible();
    await verifyGlobalSearchRaceRecovery(page);
    await page.getByLabel("Search code").fill(sentinel);
    await page.getByRole("button", { name: "Search", exact: true }).click();
    const literalFileMatch = page.getByRole("link", { name: "search-target.txt:1", exact: true });
    await expect(literalFileMatch).toBeVisible();
    await expect(page.getByText(/Global literal search checks each repository's default branch/)).toBeVisible();
    await expect(page.locator(".card").filter({ has: literalFileMatch }).getByText("main", { exact: true })).toBeVisible();
    await expect(literalFileMatch).toHaveAttribute("href", `/${org}/${repo}?ref=main&path=search-target.txt#L1`);
    await expectClientRouteTransition(
      page,
      literalFileMatch,
      (url) => url.pathname === `/${org}/${repo}`
        && url.searchParams.get("ref") === "main"
        && url.searchParams.get("path") === "search-target.txt"
        && url.searchParams.has("_rsc"),
      async () => {
        await expect(page.locator("#L1")).toContainText(sentinel);
        await expect(page).toHaveURL(/#L1$/);
      },
      undefined,
      false,
    );
    await page.goto("/search");
    await page.getByRole("button", { name: "Literal / regex" }).click();
    await page.getByLabel("Search code").fill("browser coverage");
    await page.getByRole("button", { name: "Search", exact: true }).click();
    const markdownFileMatch = page.getByRole("link", { name: "README.md:3", exact: true });
    await expect(markdownFileMatch).toBeVisible();
    await expect(markdownFileMatch).toHaveAttribute("href", `/${org}/${repo}?ref=main&path=README.md#L3`);
    await expectClientRouteTransition(
      page,
      markdownFileMatch,
      (url) => url.pathname === `/${org}/${repo}`
        && url.searchParams.get("ref") === "main"
        && url.searchParams.get("path") === "README.md"
        && url.searchParams.has("_rsc"),
      async () => {
        await expect(page.locator("#L3")).toContainText("A repository for browser coverage.");
        await expect(page).toHaveURL(/#L3$/);
      },
      undefined,
      false,
    );

    await page.goto("/login");
    await expect(page.getByRole("heading", { name: "Sign in to Forge" })).toBeVisible();
    const authWidth = await page.evaluate(() => ({ viewport: document.documentElement.clientWidth, document: document.documentElement.scrollWidth }));
    expect(authWidth.document, `auth screen overflow at ${authWidth.viewport}px`).toBeLessThanOrEqual(authWidth.viewport + 1);

    const signedOut = await page.context().request.post(`${baseURL}/api/auth/logout`);
    expect(signedOut.ok()).toBe(true);
    await page.goto("/");
    await expect(page.getByRole("heading", { name: "Repositories", level: 1 })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Public repositories", level: 2 })).toBeVisible();
    await expect(page.getByText("Explore recently updated public projects.")).toBeVisible();
    await expect(page.locator(".workspace-section-heading .workspace-text-link")).toHaveCount(0);
    await expect(page.getByText("Repositories and recent work across your Forge account.")).toHaveCount(0);
    await captureResponsiveUi(page, "dashboard");
    await page.goto(`/${org}/${repo}`);
    await expect(page.getByRole("navigation", { name: "Repository navigation" })).toBeVisible();
    await captureResponsiveUi(page, "repository");
    await page.goto("/notifications");
    await expect(page.getByRole("heading", { name: "Sign in to view your inbox" })).toBeVisible();
  });

  test("manages releases with responsive validation and recoverable edit/delete actions", async ({ page }) => {
    await signIn(page, owner);
    await page.setViewportSize({ width: 320, height: 900 });
    await page.goto(`/${org}/${repo}/releases/new`);
    const releaseForm = page.locator("form");
    const tagInput = page.getByLabel("Tag");
    const targetInput = page.getByLabel("Target (branch or sha, default: main)");
    const tagBox = await tagInput.boundingBox();
    const targetBox = await targetInput.boundingBox();
    expect(tagBox).not.toBeNull();
    expect(targetBox).not.toBeNull();
    expect(targetBox!.y).toBeGreaterThan(tagBox!.y);
    const formWidth = await page.evaluate(() => ({ viewport: document.documentElement.clientWidth, document: document.documentElement.scrollWidth }));
    expect(formWidth.document, `release form overflows at ${formWidth.viewport}px`).toBeLessThanOrEqual(formWidth.viewport + 1);

    await tagInput.fill("v0.1.0");
    await targetInput.fill("main");
    await page.getByLabel("Release title").fill("Browser-managed release");
    await page.getByLabel("Notes (Markdown)").fill("Initial browser release notes.");
    await page.getByRole("checkbox", { name: "pre-release" }).check();
    const releaseEndpoint = `**/api/${org}/${repo}/releases`;
    let duplicateConflictShown = false;
    let publishStarted = () => {};
    let resumePublish = () => {};
    const publishStartedPromise = new Promise<void>((resolve) => { publishStarted = resolve; });
    const publishHeld = new Promise<void>((resolve) => { resumePublish = resolve; });
    await page.route(releaseEndpoint, async (route) => {
      if (route.request().method() === "POST" && !duplicateConflictShown) {
        duplicateConflictShown = true;
        await route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "release already exists for this tag" }) });
      } else if (route.request().method() === "POST") {
        publishStarted();
        await publishHeld;
        await route.continue();
      } else {
        await route.continue();
      }
    });
    await page.getByRole("button", { name: "Publish release" }).click();
    await expect(releaseForm.getByRole("alert")).toHaveText("release already exists for this tag");
    await expect(tagInput).toHaveValue("v0.1.0");
    await expect(page.getByLabel("Release title")).toHaveValue("Browser-managed release");
    await tagInput.fill("v0.2.0");
    await expect(releaseForm.getByRole("alert")).toHaveCount(0);
    await page.setViewportSize({ width: 1280, height: 900 });
    const publishResponse = page.waitForResponse((response) =>
      response.request().method() === "POST" && response.url().endsWith(`/api/${org}/${repo}/releases`),
    );
    await page.getByRole("button", { name: "Publish release" }).click();
    await publishStartedPromise;
    await expect(page.getByRole("button", { name: "Publishing…" })).toBeDisabled();
    await expect(releaseForm).toHaveAttribute("aria-busy", "true");
    resumePublish();
    expect((await publishResponse).ok()).toBe(true);
    await expect(page).toHaveURL(new RegExp(`/${org}/${repo}/releases$`));
    await page.unroute(releaseEndpoint);

    const release = page.locator('[data-release-tag="v0.2.0"]');
    await expect(release.getByText("Browser-managed release", { exact: true })).toBeVisible();
    await release.getByRole("button", { name: "Edit release v0.2.0" }).click();
    await release.getByLabel("Release title").fill("Edited browser release");
    await release.getByLabel("Release notes").fill("Updated browser release notes.");
    await release.getByLabel("Pre-release").uncheck();
    const editEndpoint = `**/api/${org}/${repo}/releases/v0.2.0`;
    let failEdit = true;
    let editStarted = () => {};
    let resumeEdit = () => {};
    const editStartedPromise = new Promise<void>((resolve) => { editStarted = resolve; });
    const editHeld = new Promise<void>((resolve) => { resumeEdit = resolve; });
    await page.route(editEndpoint, async (route) => {
      if (route.request().method() === "PATCH" && failEdit) {
        failEdit = false;
        await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "Release update temporarily failed." }) });
      } else if (route.request().method() === "PATCH") {
        editStarted();
        await editHeld;
        await route.continue();
      } else {
        await route.continue();
      }
    });
    await release.getByRole("button", { name: "Save release" }).click();
    await expect(release.getByRole("alert")).toHaveText("Release update temporarily failed.");
    await expect(release.getByLabel("Release title")).toHaveValue("Edited browser release");
    await expect(release.getByLabel("Release notes")).toHaveValue("Updated browser release notes.");
    const editResponse = page.waitForResponse((response) =>
      response.request().method() === "PATCH" && response.url().endsWith(`/api/${org}/${repo}/releases/v0.2.0`),
    );
    await release.getByRole("button", { name: "Save release" }).click();
    await editStartedPromise;
    await expect(release.getByRole("button", { name: "Saving…" })).toBeDisabled();
    await expect(release.locator("form")).toHaveAttribute("aria-busy", "true");
    resumeEdit();
    expect((await editResponse).ok()).toBe(true);
    await page.unroute(editEndpoint);
    await expect(release.getByText("Edited browser release", { exact: true })).toBeVisible();
    await expect(release.getByText("Updated browser release notes.", { exact: true })).toBeVisible();
    await expect(release.getByText("pre-release", { exact: true })).toHaveCount(0);

    await release.getByRole("button", { name: "Delete release v0.2.0" }).click();
    await expect(release.getByRole("group", { name: "Confirm deletion of v0.2.0" })).toContainText("and its Git tag?");
    await release.getByRole("button", { name: "Cancel delete" }).click();
    await expect(release).toBeVisible();
    await release.getByRole("button", { name: "Delete release v0.2.0" }).click();
    let deleteStarted = () => {};
    let resumeDelete = () => {};
    const deleteStartedPromise = new Promise<void>((resolve) => { deleteStarted = resolve; });
    const deleteHeld = new Promise<void>((resolve) => { resumeDelete = resolve; });
    await page.route(editEndpoint, async (route) => {
      if (route.request().method() === "DELETE") {
        deleteStarted();
        await deleteHeld;
        await route.continue();
      } else {
        await route.continue();
      }
    });
    const deleteResponse = page.waitForResponse((response) =>
      response.request().method() === "DELETE" && response.url().endsWith(`/api/${org}/${repo}/releases/v0.2.0`),
    );
    await release.getByRole("button", { name: "Confirm delete release" }).click();
    await deleteStartedPromise;
    await expect(release.getByRole("button", { name: "Deleting…" })).toBeDisabled();
    await expect(release.getByRole("group", { name: "Confirm deletion of v0.2.0" })).toHaveAttribute("aria-busy", "true");
    resumeDelete();
    expect((await deleteResponse).ok()).toBe(true);
    await expect(release).toHaveCount(0);
  });

  test("aborts repository settings reads when navigating to another repository", async ({ page }) => {
    const settingsOwner = {
      email: "settings-browser-owner@example.test",
      name: "Settings Browser Owner",
      handle: "settingsbrowserowner",
      password: `${randomBytes(24).toString("base64url")}Aa1!`,
    };
    await register(page, settingsOwner);
    const database = new pg.Client({ connectionString: browserDatabaseUrl() });
    await database.connect();
    let settingsFixtureOrgId: number | undefined;
    let releaseDelayedSettingsResponse: (() => void) | undefined;
    let oldSettingsRequestAborted = false;
    let resolveOldSettingsRequestStarted: (() => void) | undefined;
    const oldSettingsRequestStarted = new Promise<void>((resolve) => { resolveOldSettingsRequestStarted = resolve; });
    const settingsOrg = `settings-browser-${randomBytes(4).toString("hex")}`;
    const originalRepo = "settings-original";
    const secondRepo = "settings-second";
    const oldSettingsEndpoint = `**/api/${settingsOrg}/${originalRepo}/settings`;
    const settingsRequestFailed = (request: Request) => {
      if (new URL(request.url()).pathname === `/api/${settingsOrg}/${originalRepo}/settings`) oldSettingsRequestAborted = true;
    };
    try {
      const userResult = await database.query("SELECT id FROM users WHERE email = $1", [settingsOwner.email]);
      expect(userResult.rows).toHaveLength(1);
      const orgResult = await database.query(
        `INSERT INTO organizations (slug, name, owner_id) VALUES ($1, 'Settings Browser Org', $2) RETURNING id`,
        [settingsOrg, userResult.rows[0]!.id],
      );
      expect(orgResult.rows).toHaveLength(1);
      settingsFixtureOrgId = orgResult.rows[0]!.id as number;
      await database.query(
        `INSERT INTO repositories (org_id, name, visibility, default_branch, protected_branches)
         VALUES ($1, $2, 'public', 'main', '["main", "release"]'::jsonb),
                ($1, $3, 'public', 'main', '["release"]'::jsonb)`,
        [settingsFixtureOrgId, originalRepo, secondRepo],
      );
      page.on("requestfailed", settingsRequestFailed);
      let delayedSettingsCaptured = false;
      await page.route(oldSettingsEndpoint, async (route) => {
        if (route.request().method() === "GET" && !delayedSettingsCaptured) {
          delayedSettingsCaptured = true;
          resolveOldSettingsRequestStarted?.();
          await new Promise<void>((resolve) => { releaseDelayedSettingsResponse = resolve; });
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              protectedBranches: ["stale-branch"],
              visibility: "public",
              authenticated: true,
              canManageProtection: true,
              canManageWebhooks: true,
            }),
          }).catch(() => {});
        } else {
          await route.continue();
        }
      });

      await page.goto(`/${settingsOrg}/${originalRepo}/settings`, { waitUntil: "domcontentloaded" });
      await oldSettingsRequestStarted;
      await page.keyboard.press("Control+k");
      const repositorySearch = page.getByRole("combobox", { name: "Search commands and repositories" });
      await repositorySearch.fill(secondRepo);
      const secondRepository = page.getByRole("option").filter({ hasText: `${settingsOrg}/${secondRepo}` }).first();
      await expect(secondRepository).toBeVisible();
      await secondRepository.click();
      await expect(page).toHaveURL(new RegExp(`/${settingsOrg}/${secondRepo}$`));
      await page.getByRole("link", { name: "Settings", exact: true }).click();
      await expect(page.getByLabel("Protected branch names, separated by commas")).toHaveValue("release");
      await expect.poll(() => oldSettingsRequestAborted).toBe(true);

      releaseDelayedSettingsResponse?.();
      releaseDelayedSettingsResponse = undefined;
      await page.unroute(oldSettingsEndpoint);
      await page.goto(`/${settingsOrg}/${originalRepo}/settings`);
      await expect(page.getByLabel("Protected branch names, separated by commas")).toHaveValue("main, release");
    } finally {
      releaseDelayedSettingsResponse?.();
      await page.unroute(oldSettingsEndpoint).catch(() => {});
      page.off("requestfailed", settingsRequestFailed);
      if (settingsFixtureOrgId !== undefined) await database.query("DELETE FROM organizations WHERE id = $1", [settingsFixtureOrgId]);
      await database.end();
    }
  });

  test("stars, watches, and forks a repository with accessible failure recovery", async ({ page }) => {
    const repoPath = `/${org}/${repo}`;
    await page.goto(repoPath);

    for (const action of [
      { label: /^Star\b/, name: "Star" },
      { label: /^Watch\b/, name: "Watch" },
      { label: /^Fork\b/, name: "Fork" },
    ]) {
      await page.goto(repoPath);
      await page.getByRole("button", { name: action.label }).click();
      await expect(page).toHaveURL(/\/login\?next=/);
      expect(new URL(page.url()).searchParams.get("next")).toBe(repoPath);
    }

    await signIn(page, owner);
    await page.goto(repoPath);

    let failStar = true;
    const starEndpoint = `**/api/${org}/${repo}/star`;
    await page.route(starEndpoint, async (route) => {
      if (route.request().method() === "POST" && failStar) {
        failStar = false;
        await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "star service temporarily unavailable" }) });
      } else {
        await route.continue();
      }
    });
    const starButton = page.getByRole("button", { name: /^Star\b/ });
    await starButton.click();
    const starAlert = page.locator(".repo-social [role=alert]");
    await expect(starAlert).toHaveText("star service temporarily unavailable");
    await expect(starAlert).toHaveAttribute("aria-atomic", "true");
    await expect(starButton).toHaveText(/^Star\s*0$/);
    await starButton.click();
    await expect(page.getByRole("button", { name: /^Starred\b/ })).toHaveText(/^Starred\s*1$/);
    await page.getByRole("button", { name: /^Starred\b/ }).click();
    await expect(page.getByRole("button", { name: /^Star\b/ })).toHaveText(/^Star\s*0$/);
    await page.unroute(starEndpoint);

    let failWatch = true;
    const watchEndpoint = `**/api/${org}/${repo}/watch`;
    await page.route(watchEndpoint, async (route) => {
      if (route.request().method() === "POST" && failWatch) {
        failWatch = false;
        await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "watch service temporarily unavailable" }) });
      } else {
        await route.continue();
      }
    });
    const watchButton = page.getByRole("button", { name: /^Watch\b/ });
    await watchButton.click();
    await expect(page.locator(".repo-social [role=alert]")).toHaveText("watch service temporarily unavailable");
    await expect(watchButton).toHaveText(/^Watch\s*0$/);
    await watchButton.click();
    await expect(page.getByRole("button", { name: /^Watching\b/ })).toHaveText(/^Watching\s*1$/);
    await page.getByRole("button", { name: /^Watching\b/ }).click();
    await expect(page.getByRole("button", { name: /^Watch\b/ })).toHaveText(/^Watch\s*0$/);
    await page.unroute(watchEndpoint);

    let failFork = true;
    const forkEndpoint = `**/api/${org}/${repo}/fork`;
    await page.route(forkEndpoint, async (route) => {
      if (route.request().method() === "POST" && failFork) {
        failFork = false;
        await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "fork service temporarily unavailable" }) });
      } else {
        await route.continue();
      }
    });
    const forkButton = page.getByRole("button", { name: /^Fork\b/ });
    await forkButton.click();
    await expect(page.locator(".repo-social [role=alert]")).toHaveText("fork service temporarily unavailable");
    await expect(forkButton).toHaveText(/^Fork\s*0$/);
    await forkButton.click();
    await expect(page).toHaveURL(new RegExp(`/${owner.handle}/${repo}$`));
    await expect(page.getByText(`forked from ${org}/${repo}`)).toBeVisible();
    await page.unroute(forkEndpoint);

    const forkStar = page.getByRole("button", { name: /^Star\b/ });
    await forkStar.click();
    await expect(page.getByRole("button", { name: /^Starred\b/ })).toHaveText(/^Starred\s*1$/);
    const forkWatch = page.getByRole("button", { name: /^Watch\b/ });
    await forkWatch.click();
    await expect(page.getByRole("button", { name: /^Watching\b/ })).toHaveText(/^Watching\s*1$/);

    let documentNavigations = 0;
    const countDocumentNavigation = (request: Request) => {
      if (request.isNavigationRequest() && request.resourceType() === "document") documentNavigations += 1;
    };
    page.on("request", countDocumentNavigation);
    await page.getByRole("link", { name: `${org}/${repo}`, exact: true }).click();
    await expect(page).toHaveURL(repoPath);
    await expect(page.getByRole("heading", { name: new RegExp(`${org}\\s+${repo}`) })).toBeVisible();
    await expect(page.getByRole("button", { name: /^Star\b/ })).toHaveText(/^Star\s*0$/);
    await expect(page.getByRole("button", { name: /^Watch\b/ })).toHaveText(/^Watch\s*0$/);
    expect(documentNavigations).toBe(0);
    page.off("request", countDocumentNavigation);

    await page.goto(repoPath);
    await expect(page.locator(".repo-social button").nth(2)).toHaveText(/^Fork\s*1$/);
  });

  test("creates an issue, updates repository settings, and shows signed-out recovery", async ({ page }) => {
    test.setTimeout(240_000);
    await signIn(page, owner);
    await page.goto(`/${org}/${repo}/issues/new`);
    await captureResponsiveUi(page, "new-issue");
    const createButton = page.locator(".new-intent-submit-row button");
    await expect(createButton).toHaveText("Create issue");
    await expect(createButton).toBeDisabled();
    await expect(page.getByRole("heading", { name: "Create a new issue" })).toBeVisible();
    await page.getByPlaceholder("Rate-limit the auth endpoint").fill("Browser-created issue");
    await page.getByPlaceholder(/What should happen/).fill("Confirm the issue flow works in a browser.");
    await page.getByRole("radio", { name: /Intent/ }).check();
    await expect(page.getByRole("heading", { name: "Create a new intent" })).toBeVisible();
    await expect(createButton).toHaveText("Create intent");
    await page.getByRole("radio", { name: /Issue/ }).check();
    await expect(page.getByRole("heading", { name: "Create a new issue" })).toBeVisible();
    const issueEndpoint = `**/api/${org}/${repo}/issues`;
    let issueCreateAttempts = 0;
    let issueRetryBody: Record<string, unknown> | undefined;
    await page.route(issueEndpoint, async (route) => {
      if (route.request().method() === "POST" && issueCreateAttempts++ === 0) {
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({ error: "Temporary failure. Please try again." }),
        });
      } else {
        if (route.request().method() === "POST") issueRetryBody = route.request().postDataJSON() as Record<string, unknown>;
        await route.continue();
      }
    });
    await page.getByRole("button", { name: "Create issue" }).click();
    await expect(page.locator(".new-intent-error")).toHaveText("Temporary failure. Please try again.");
    await expect(page.getByLabel("Title")).toHaveValue("Browser-created issue");
    await expect(page.getByPlaceholder(/What should happen/)).toHaveValue("Confirm the issue flow works in a browser.");
    await page.getByPlaceholder(/What should happen/).fill("Corrected after the first submission failed.");
    await expect(page.locator(".new-intent-error")).toHaveCount(0);
    const issueDetailPath = `/${org}/${repo}/issues/1`;
    const issueDetailRscRoute = `**${issueDetailPath}?_rsc=*`;
    let interruptedIssueRoute = false;
    await page.route(issueDetailRscRoute, async (route) => {
      if (!interruptedIssueRoute && new URL(route.request().url()).searchParams.has("_rsc")) {
        interruptedIssueRoute = true;
        await route.abort();
      } else {
        await route.continue();
      }
    });
    let issueDetailDocumentNavigations = 0;
    const trackIssueDetailDocumentNavigation = (request: import("@playwright/test").Request) => {
      if (request.isNavigationRequest() && request.resourceType() === "document"
        && new URL(request.url()).pathname === issueDetailPath) issueDetailDocumentNavigations++;
    };
    page.on("request", trackIssueDetailDocumentNavigation);
    await page.getByRole("button", { name: "Create issue" }).click();
    await expect(page).toHaveURL(new RegExp(`${org}/${repo}/issues/1$`));
    await expect(page.getByRole("heading", { name: "Browser-created issue" })).toBeVisible();
    page.off("request", trackIssueDetailDocumentNavigation);
    expect(interruptedIssueRoute).toBe(true);
    expect(issueDetailDocumentNavigations).toBe(1);
    await page.unroute(issueDetailRscRoute);
    await expect(page).toHaveURL(new RegExp(`${org}/${repo}/issues/1$`));
    expect(issueCreateAttempts).toBe(2);
    expect(issueRetryBody).toMatchObject({
      title: "Browser-created issue",
      description: "Corrected after the first submission failed.",
      kind: "issue",
    });
    await page.unroute(issueEndpoint);
    await expect(page.getByRole("heading", { name: "Browser-created issue" })).toBeVisible();
    await expect(page.getByText("Corrected after the first submission failed.", { exact: true })).toBeVisible();
    await expect(page.locator(".repo-tab-count-announcement")).toHaveText("Open issue count is now 1.");
    await expect(page.locator(".repo-tab-count-announcement")).toHaveAttribute("aria-live", "polite");
    await expect(page.locator(".repo-tab-count-announcement")).toHaveAttribute("aria-atomic", "true");
    await expect(page.locator(".intent-status-pill")).toHaveText("Open");
    await expect(page.getByRole("navigation", { name: "Repository navigation" }).getByRole("link", { name: "Issues 1 open" })).toBeVisible();
    await expect(page.locator(".intent-detail-author")).toContainText("Opened by");
    await expect(page.locator(".intent-detail-author")).toContainText("Browser Owner");

    const planActions = page.locator(".intent-plan-actions");
    const planButton = planActions.getByRole("button", { name: "Draft implementation plan" });
    const planEndpoint = `**/api/${org}/${repo}/issues/1/plan`;
    await page.route(planEndpoint, async (route) => route.fulfill({
      status: 503,
      contentType: "application/json",
      body: JSON.stringify({ error: "planning temporarily unavailable" }),
    }));
    await planButton.focus();
    await page.keyboard.press("Enter");
    await expect(planActions.getByRole("alert")).toHaveText("planning temporarily unavailable");
    await expect(planButton).toBeFocused();
    await page.unroute(planEndpoint);
    await page.route(planEndpoint, async (route) => route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ queued: false }),
    }));
    await planButton.focus();
    await page.keyboard.press("Enter");
    await expect(planActions.getByRole("alert")).toHaveText("The plan could not be queued. Please try again.");
    await expect(planButton).toBeFocused();
    await page.unroute(planEndpoint);
    await page.route(planEndpoint, async (route) => route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ queued: true }),
    }));
    await planButton.focus();
    await page.keyboard.press("Enter");
    await expect(planActions.getByRole("alert")).toHaveText("The plan could not be queued. Please try again.");
    await expect(planButton).toBeFocused();
    await page.unroute(planEndpoint);

    const scaffoldButton = planActions.getByRole("button", { name: "Create branch scaffold" });
    const scaffoldEndpoint = `**/api/${org}/${repo}/issues/1/scaffold`;
    let scaffoldAttempts = 0;
    const scaffoldResponseReleases: Array<() => void> = [];
    await page.route(scaffoldEndpoint, async (route) => {
      await new Promise<void>((resolve) => scaffoldResponseReleases.push(resolve));
      await route.fulfill({
        status: 201,
        contentType: "application/json",
        body: JSON.stringify(++scaffoldAttempts === 1
          ? { ok: true }
          : { ok: true, branch: "i1-browser-scaffold" }),
      });
    });
    await scaffoldButton.focus();
    await page.keyboard.press("Enter");
    const planStatus = planActions.getByRole("status");
    await expect(planStatus).toHaveText("Creating branch scaffold…");
    await expect(scaffoldButton).toBeDisabled();
    await expect.poll(() => scaffoldResponseReleases.length).toBe(1);
    scaffoldResponseReleases.shift()?.();
    await expect(planActions.getByRole("alert")).toHaveText("The server did not return a branch name. Please try again.");
    await expect(scaffoldButton).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(planStatus).toHaveText("Creating branch scaffold…");
    await expect(scaffoldButton).toBeDisabled();
    await expect.poll(() => scaffoldResponseReleases.length).toBe(1);
    scaffoldResponseReleases.shift()?.();
    await expect(planStatus).toHaveText("Scaffold branch created: i1-browser-scaffold");
    await expect(planActions.getByRole("alert")).toHaveCount(0);
    expect(scaffoldAttempts).toBe(2);
    await page.unroute(scaffoldEndpoint);

    let failLabelUpdate = true;
    let failDetailsUpdate = true;
    let labelUpdateAttempts = 0;
    let detailsUpdateAttempts = 0;
    const issueMutationEndpoint = `**/api/${org}/${repo}/issues/1`;
    await page.route(issueMutationEndpoint, async (route) => {
      if (route.request().method() !== "PATCH") {
        await route.continue();
        return;
      }
      const body = route.request().postDataJSON() as Record<string, unknown>;
      if (Array.isArray(body.labels) && failLabelUpdate) {
        failLabelUpdate = false;
        labelUpdateAttempts++;
        await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "label service temporarily unavailable" }) });
      } else if (typeof body.title === "string" && failDetailsUpdate) {
        failDetailsUpdate = false;
        detailsUpdateAttempts++;
        await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "issue update temporarily unavailable" }) });
      } else {
        if (Array.isArray(body.labels)) labelUpdateAttempts++;
        if (typeof body.title === "string") detailsUpdateAttempts++;
        await route.continue();
      }
    });
    const sidebarAlert = page.locator("aside [role=alert]");
    const labelDraft = page.getByPlaceholder("add label…");
    await labelDraft.fill("needs-triage");
    await labelDraft.press("Enter");
    await expect(sidebarAlert).toHaveText("label service temporarily unavailable");
    await expect(labelDraft).toHaveValue("needs-triage");
    await expect(page.getByText("needs-triage ×", { exact: true })).toHaveCount(0);
    await page.getByRole("button", { name: "Add", exact: true }).click();
    await expect(page.getByText("needs-triage ×", { exact: true })).toBeVisible();
    await expect(labelDraft).toHaveValue("");
    await page.reload();
    await expect(page.getByText("needs-triage ×", { exact: true })).toBeVisible();

    await page.getByRole("button", { name: "Edit", exact: true }).click();
    const detailsEditor = page.locator(".card").filter({ has: page.getByRole("button", { name: "Save", exact: true }) });
    const titleDraft = detailsEditor.locator("input");
    const descriptionDraft = detailsEditor.locator("textarea");
    await titleDraft.fill("Changed title before retry");
    await descriptionDraft.fill("Changed details before retry.");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(sidebarAlert).toHaveText("issue update temporarily unavailable");
    await expect(titleDraft).toHaveValue("Changed title before retry");
    await expect(descriptionDraft).toHaveValue("Changed details before retry.");
    await expect(page.getByText("needs-triage ×", { exact: true })).toBeVisible();
    await titleDraft.fill("Browser-created issue");
    await descriptionDraft.fill("Issue details saved after retry.");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByRole("button", { name: "Edit", exact: true })).toBeVisible();
    await expect(detailsEditor.locator("input")).toHaveCount(0);
    await expect(page.getByText("Issue details saved after retry.", { exact: true })).toBeVisible();
    await page.reload();
    await expect(page.getByRole("heading", { name: "Browser-created issue" })).toBeVisible();
    await expect(page.getByText("Issue details saved after retry.", { exact: true })).toBeVisible();
    expect(labelUpdateAttempts).toBe(2);
    expect(detailsUpdateAttempts).toBe(2);
    await page.unroute(issueMutationEndpoint);

    await page.getByLabel("Write a comment").fill("Browser issue discussion comment.");
    const issueCommentResponse = page.waitForResponse((response) =>
      response.request().method() === "POST" && response.url().endsWith(`/api/${org}/${repo}/issues/1/comments`),
    );
    await page.getByRole("button", { name: "Comment", exact: true }).click();
    const issueCommentResult = await issueCommentResponse;
    expect(issueCommentResult.ok()).toBe(true);
    expect(await issueCommentResult.json()).toMatchObject({
      ok: true,
      comment: {
        body: "Browser issue discussion comment.",
        inReplyTo: null,
        authorHandle: owner.handle,
        authorName: owner.name,
      },
    });
    const issueComment = page.locator(".intent-comment").filter({ hasText: "Browser issue discussion comment." });
    await expect(issueComment).toBeVisible();
    await expect(page.getByRole("region", { name: "Discussion" }).getByText("1 comment")).toHaveAttribute("aria-live", "polite");
    await issueComment.getByRole("button", { name: "Reply" }).click();
    await page.getByLabel("Write a reply").fill("Browser issue discussion reply.");
    await page.getByRole("button", { name: "Post reply" }).click();
    await expect(page.getByText("Browser issue discussion reply.", { exact: true })).toBeVisible();
    await captureResponsiveUi(page, "issue-detail");

    const repoNavigation = page.getByRole("navigation", { name: "Repository navigation" });
    await page.getByRole("button", { name: "Close", exact: true }).click();
    await expect(page.getByRole("button", { name: "Reopen", exact: true })).toBeVisible();
    await expect(page.locator(".intent-status-pill")).toHaveText("Closed");
    await expect(page.locator(".repo-tab-count-announcement")).toHaveText("Open issue count is now 0.");
    await expect(repoNavigation.getByRole("link", { name: "Issues", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Reopen", exact: true }).click();
    await expect(page.getByRole("button", { name: "Close", exact: true })).toBeVisible();
    await expect(page.locator(".intent-status-pill")).toHaveText("Open");
    await expect(page.locator(".repo-tab-count-announcement")).toHaveText("Open issue count is now 1.");
    await expect(repoNavigation.getByRole("link", { name: "Issues 1 open", exact: true })).toBeVisible();

    let failedIssueRefreshes = 0;
    let abortNextIssueRefresh = true;
    const failIssueRefresh = async (route: Route) => {
      const url = new URL(route.request().url());
      if (url.pathname === `/${org}/${repo}/issues/1` && url.searchParams.has("_rsc")) {
        if (abortNextIssueRefresh) {
          abortNextIssueRefresh = false;
          failedIssueRefreshes++;
          await route.abort();
        } else {
          await route.continue();
        }
      } else {
        await route.continue();
      }
    };
    await page.route("**/*", failIssueRefresh);
    await page.getByRole("button", { name: "Close", exact: true }).click();
    await expect(page.locator(".intent-status-pill")).toHaveText("Closed");
    await expect.poll(() => failedIssueRefreshes).toBeGreaterThan(0);
    await page.unroute("**/*", failIssueRefresh);
    await page.waitForLoadState("domcontentloaded");
    await page.getByRole("button", { name: "Open command palette" }).click();
    await expect(page.getByRole("dialog", { name: "Command palette" })).toBeVisible();
    await page.keyboard.press("Escape");
    const issueStatusApiPath = `/api/${org}/${repo}/issues/1`;
    const issueStatusRequests: string[] = [];
    const trackIssueStatusRequest = (request: Request) => {
      const url = new URL(request.url());
      if (request.method() === "GET" && url.pathname === issueStatusApiPath) issueStatusRequests.push(url.href);
    };
    let issueStatusRefreshes = 0;
    let releaseStaleIssueStatusResponse!: () => void;
    const staleIssueStatusResponse = new Promise<void>((resolve) => { releaseStaleIssueStatusResponse = resolve; });
    const staleIssueUpdatedAt = new Date().toISOString();
    const issueStatusRoute = async (route: Route) => {
      if (route.request().method() !== "GET") return route.continue();
      issueStatusRefreshes++;
      if (issueStatusRefreshes === 1) {
        await staleIssueStatusResponse;
        try {
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ status: "closed", updatedAt: staleIssueUpdatedAt }),
          });
        } catch (error) {
          if (!route.request().failure()) throw error;
        }
        return;
      }
      await route.continue();
    };
    page.on("request", trackIssueStatusRequest);
    await page.route((url) => url.pathname === issueStatusApiPath && !url.searchParams.has("planStatus"), issueStatusRoute);
    const setIssuePageVisibility = async (visibilityState: "visible" | "hidden") => {
      await page.evaluate((state) => {
        Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
        document.dispatchEvent(new Event("visibilitychange"));
      }, visibilityState);
      await expect.poll(() => page.evaluate(() => document.visibilityState)).toBe(visibilityState);
    };
    try {
      await expect(page.locator(".intent-status-pill")).toHaveAttribute("data-refresh-ready", "true");
      expect(await page.evaluate(() => document.visibilityState)).toBe("visible");
      // Headless Chromium does not reliably transfer native focus between pages.
      await setIssuePageVisibility("hidden");
      await setIssuePageVisibility("visible");
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await expect.poll(() => ({ requests: issueStatusRequests.length, intercepted: issueStatusRefreshes }))
        .toEqual({ requests: 1, intercepted: 1 });

      const externalIssueReopen = await page.context().request.patch(`${baseURL}/api/${org}/${repo}/issues/1`, {
        data: { status: "open" },
      });
      expect(externalIssueReopen.ok()).toBe(true);
      await setIssuePageVisibility("hidden");
      await setIssuePageVisibility("visible");
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      const releaseStaleResponse = () => releaseStaleIssueStatusResponse();
      await expect.poll(() => issueStatusRefreshes).toBeGreaterThanOrEqual(2);
      releaseStaleResponse();
      await expect.poll(() => issueStatusRequests.length).toBe(2);
      await expect(page.locator(".intent-detail-opened .intent-status-pill.status-open").first()).toBeVisible();
      await expect(page.getByRole("button", { name: "Close", exact: true })).toBeVisible();
      await expect(page.getByRole("button", { name: "Reopen", exact: true })).toHaveCount(0);
      await expect(repoNavigation.getByRole("link", { name: "Issues 1 open", exact: true })).toBeVisible();
      await expect(page.locator(".repo-tab-count-announcement")).toHaveText("Open issue count is now 1.");
    } finally {
      releaseStaleIssueStatusResponse();
      await page.unroute((url) => url.pathname === issueStatusApiPath && !url.searchParams.has("planStatus"), issueStatusRoute);
      page.off("request", trackIssueStatusRequest);
      await page.evaluate(() => { delete (document as unknown as { visibilityState?: string }).visibilityState; }).catch(() => {});
    }

    let planPollingStarted = false;
    let planStatusChecks = 0;
    let planStatusSequence = ["drafting", "ready"];
    const planStatusPath = `/api/${org}/${repo}/issues/1`;
    const planStatusEndpoint = (url: URL) => url.pathname === planStatusPath && url.searchParams.get("planStatus") === "1";
    await page.route(planStatusEndpoint, async (route) => {
      if (!planPollingStarted || route.request().method() !== "GET") return route.continue();
      const planState = planStatusSequence[Math.min(planStatusChecks, planStatusSequence.length - 1)] ?? "failed";
      planStatusChecks += 1;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          planState,
          planError: planState === "failed" ? "The plan provider is temporarily unavailable." : null,
        }),
      });
    });
    await page.route(planEndpoint, async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 300));
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ queued: true, jobId: 42 }),
      });
    });
    await planButton.focus();
    planPollingStarted = true;
    await page.keyboard.press("Enter");
    const planQueuedStatus = planActions.getByRole("status");
    await expect(planQueuedStatus).toHaveText("Drafting an implementation plan…");
    await expect(planButton).toBeDisabled();
    await expect(scaffoldButton).toBeDisabled();
    const issuesTab = repoNavigation.getByRole("link", { name: "Issues 1 open", exact: true });
    await issuesTab.focus();
    await expect(planQueuedStatus).toHaveText("Plan queued — it appears on this page when ready.");
    await expect(planButton).toBeDisabled();
    await expect(issuesTab).toBeFocused();
    await expect.poll(() => planStatusChecks, { timeout: 8_000 }).toBeGreaterThanOrEqual(2);
    await expect(planQueuedStatus).toHaveText("The implementation plan is ready.");
    await expect(issuesTab).toBeFocused();
    await expect(planActions).toHaveCount(1);
    planPollingStarted = false;
    await page.unroute(planEndpoint);

    planStatusSequence = ["drafting", "failed"];
    planStatusChecks = 0;
    planPollingStarted = true;
    await page.route(planEndpoint, async (route) => route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ queued: true, jobId: 43 }),
    }));
    await expect(planActions).toHaveCount(1);
    await planButton.focus();
    await page.keyboard.press("Enter");
    await expect(planQueuedStatus).toHaveText("Plan queued — it appears on this page when ready.");
    await expect(planButton).toBeDisabled();
    await issuesTab.focus();
    await expect(planActions.getByRole("alert")).toHaveText("The plan provider is temporarily unavailable.");
    await expect.poll(() => planStatusChecks, { timeout: 8_000 }).toBeGreaterThanOrEqual(2);
    await expect(issuesTab).toBeFocused();
    planPollingStarted = false;
    await page.unroute(planEndpoint);

    planStatusSequence = ["drafting"];
    planStatusChecks = 0;
    planPollingStarted = true;
    let planPageRscRefreshes = 0;
    const trackPlanPageRefresh = (request: Request) => {
      const url = new URL(request.url());
      if (url.pathname === `/${org}/${repo}/issues/1` && url.searchParams.has("_rsc")) planPageRscRefreshes++;
    };
    page.on("request", trackPlanPageRefresh);
    await page.route(planEndpoint, async (route) => route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ queued: true, jobId: 44 }),
    }));
    await planButton.focus();
    await page.keyboard.press("Enter");
    await expect(planQueuedStatus).toHaveText("Plan queued — it appears on this page when ready.");
    await expect(planButton).toBeDisabled();
    await expect(scaffoldButton).toBeDisabled();
    await issuesTab.focus();
    const pageRefreshesBeforeTimeout = planPageRscRefreshes;
    await page.evaluate(() => {
      const dateHarness = window as unknown as { __forgeOriginalDateNow?: typeof Date.now };
      dateHarness.__forgeOriginalDateNow = Date.now;
      Date.now = () => dateHarness.__forgeOriginalDateNow!() + 121_000;
    });
    const statusChecksAtTimeout = planStatusChecks;
    try {
      await expect(planActions.getByRole("alert")).toContainText(
        "Plan status is taking longer than expected. You can check again or return to this issue later.",
      );
      await expect(planActions.getByRole("button", { name: "Check plan status again" })).toBeVisible();
    } finally {
      await page.evaluate(() => {
        const dateHarness = window as unknown as { __forgeOriginalDateNow?: typeof Date.now };
        if (dateHarness.__forgeOriginalDateNow) Date.now = dateHarness.__forgeOriginalDateNow;
        delete dateHarness.__forgeOriginalDateNow;
      });
    }
    expect(planStatusChecks).toBe(statusChecksAtTimeout);
    expect(planPageRscRefreshes).toBe(pageRefreshesBeforeTimeout);
    await expect(issuesTab).toBeFocused();

    planStatusSequence = ["ready"];
    await planActions.getByRole("button", { name: "Check plan status again" }).click();
    await expect(planQueuedStatus).toHaveText("Checking implementation-plan status…");
    await expect(planQueuedStatus).toHaveText("The implementation plan is ready.", { timeout: 8_000 });
    await expect(planActions.getByRole("alert")).toHaveCount(0);
    await expect.poll(() => planPageRscRefreshes, { timeout: 8_000 }).toBeGreaterThan(pageRefreshesBeforeTimeout);

    page.off("request", trackPlanPageRefresh);
    planPollingStarted = false;
    await page.unroute(planEndpoint);
    await page.unroute(planStatusEndpoint);

    await page.goto(`/${org}/${repo}/issues`);
    await expect(page.getByRole("heading", { name: "Issues", exact: true })).toBeVisible();
    await expect(page.getByRole("link", { name: "New issue" })).toBeVisible();
    await expect(page.locator(".intent-list-row")).toContainText("Browser-created issue");
    await expect(page.locator(".intent-status-pill")).toHaveText("Open");
    const issueFilters = page.getByRole("navigation", { name: "Issue filters" });
    await issueFilters.getByRole("link", { name: /Open/ }).click();
    await expect(page).toHaveURL(/state=open/);
    await expect(page.locator(".intent-list-row")).toHaveCount(1);
    const issueSearch = page.getByRole("searchbox", { name: "Search issues in this repository" });
    await issueSearch.fill("no matching issue");
    await page.getByRole("button", { name: "Search", exact: true }).click();
    await expect(page).toHaveURL(/q=no\+matching\+issue/);
    await expect(page.getByText("No issues match these filters")).toBeVisible();
    await page.getByRole("link", { name: "Clear issue filters" }).click();
    await expect(page.locator(".intent-list-row")).toContainText("Browser-created issue");
    await expectClientRouteTransition(
      page,
      page.locator(".intent-list-row"),
      (url) => url.pathname === `/${org}/${repo}/issues/1` && url.searchParams.has("_rsc"),
      async () => expect(page.getByRole("heading", { name: "Browser-created issue" })).toBeVisible(),
    );
    await captureResponsiveUi(page, "issue-list");

    const fixtureDb = new pg.Client({ connectionString: browserDatabaseUrl() });
    await fixtureDb.connect();
    let fixtureActivityRows: Array<{ id: number; title: string }> = [];
    let fixtureRepositoryId: number | undefined;
    try {
      const repositoryResult = await fixtureDb.query(
        `SELECT r.id FROM repositories r JOIN organizations o ON o.id = r.org_id WHERE o.slug = $1 AND r.name = $2`,
        [org, repo],
      );
      expect(repositoryResult.rows).toHaveLength(1);
      const repositoryId = repositoryResult.rows[0]!.id as number;
      fixtureRepositoryId = repositoryId;
      await fixtureDb.query(
        `INSERT INTO activities (repo_id, type, data, created_at)
         SELECT $1, 'intent_created',
           jsonb_build_object('title', 'Inbox cursor fixture ' || lpad(seed_index::text, 3, '0'), 'number', 1),
           now() - seed_index * interval '1 second'
         FROM generate_series(1, 55) AS seed_index
         ORDER BY seed_index`,
        [repositoryId],
      );
      const ownerResult = await fixtureDb.query("SELECT id FROM users WHERE handle = $1", [owner.handle]);
      expect(ownerResult.rows).toHaveLength(1);
      const ownerId = ownerResult.rows[0]!.id as number;
      await fixtureDb.query(
        `WITH seeded_pull_requests AS (
           INSERT INTO pull_requests (repo_id, number, title, base_branch, head_branch, status, author_id, updated_at)
           SELECT $1, 1000 + seed_index, 'Review queue fixture ' || lpad(seed_index::text, 2, '0'),
             'main', 'review-queue-fixture-' || seed_index::text, 'open', $2,
             now() - seed_index * interval '1 minute'
           FROM generate_series(1, 25) AS seed_index
           ORDER BY seed_index
           RETURNING id
         )
         INSERT INTO pr_review_requests (pr_id, user_id, source)
         SELECT id, $2, 'manual' FROM seeded_pull_requests`,
        [repositoryId, ownerId],
      );
      const fixtureRowsResult = await fixtureDb.query(
        `SELECT id, data->>'title' AS title FROM activities
         WHERE repo_id = $1 AND data->>'title' LIKE 'Inbox cursor fixture %' ORDER BY id ASC`,
        [repositoryId],
      );
      fixtureActivityRows = fixtureRowsResult.rows as Array<{ id: number; title: string }>;
      expect(fixtureActivityRows).toHaveLength(55);
    } finally {
      await fixtureDb.end();
    }

    const invalidInboxCursor = await page.context().request.get(`${baseURL}/api/notifications?before=invalid`);
    expect(invalidInboxCursor.status()).toBe(400);
    const invalidReviewCursor = await page.context().request.get(`${baseURL}/api/notifications?reviewBefore=invalid`);
    expect(invalidReviewCursor.status()).toBe(400);
    const latestInboxResponse = await page.context().request.get(`${baseURL}/api/notifications`);
    expect(latestInboxResponse.ok()).toBe(true);
    const latestInboxPage = await latestInboxResponse.json() as {
      notifications: Array<{ id: number; data: Record<string, unknown> }>;
      hasMore: boolean;
      nextCursor: string | null;
      unread: number;
      needsReview: Array<{ repo: string; number: number; title: string; source: string }>;
      needsReviewCount: number;
      needsReviewHasMore: boolean;
      needsReviewNextCursor: string | null;
    };
    expect(latestInboxPage.notifications).toHaveLength(50);
    expect(latestInboxPage.hasMore).toBe(true);
    expect(latestInboxPage.nextCursor).toMatch(/^\d+$/);
    expect(latestInboxPage.notifications[0]?.id).toBe(fixtureActivityRows[54]?.id);
    expect(latestInboxPage.notifications.at(-1)?.id).toBe(fixtureActivityRows[5]?.id);
    expect(latestInboxPage.needsReview).toHaveLength(20);
    expect(latestInboxPage.needsReview[0]?.title).toBe("Review queue fixture 25");
    expect(latestInboxPage.needsReview.at(-1)?.title).toBe("Review queue fixture 06");
    expect(latestInboxPage.needsReviewCount).toBe(25);
    expect(latestInboxPage.needsReviewHasMore).toBe(true);
    expect(latestInboxPage.needsReviewNextCursor).toMatch(/^\d+$/);
    const olderReviewResponse = await page.context().request.get(
      `${baseURL}/api/notifications?reviewBefore=${encodeURIComponent(latestInboxPage.needsReviewNextCursor!)}`,
    );
    expect(olderReviewResponse.ok()).toBe(true);
    const olderReviewPage = await olderReviewResponse.json() as {
      needsReview: Array<{ repo: string; number: number; title: string; source: string }>;
      needsReviewCount: number;
      needsReviewHasMore: boolean;
      needsReviewNextCursor: string | null;
      unread: number;
    };
    expect(olderReviewPage.needsReview).toHaveLength(5);
    expect(olderReviewPage.needsReview[0]?.title).toBe("Review queue fixture 05");
    expect(olderReviewPage.needsReview.at(-1)?.title).toBe("Review queue fixture 01");
    expect(olderReviewPage.needsReviewCount).toBe(25);
    expect(olderReviewPage.needsReviewHasMore).toBe(false);
    expect(olderReviewPage.needsReviewNextCursor).toBeNull();
    expect(olderReviewPage.unread).toBe(latestInboxPage.unread);
    const reviewPageKeys = [...latestInboxPage.needsReview, ...olderReviewPage.needsReview]
      .map((reviewRequest) => `${reviewRequest.repo}#${reviewRequest.number}`);
    expect(new Set(reviewPageKeys).size).toBe(25);
    const olderInboxResponse = await page.context().request.get(
      `${baseURL}/api/notifications?before=${encodeURIComponent(latestInboxPage.nextCursor!)}`,
    );
    expect(olderInboxResponse.ok()).toBe(true);
    const olderInboxPage = await olderInboxResponse.json() as {
      notifications: Array<{ id: number; data: Record<string, unknown> }>;
      hasMore: boolean;
      nextCursor: string | null;
    };
    expect(olderInboxPage.hasMore).toBe(false);
    expect(olderInboxPage.nextCursor).toBeNull();
    expect(olderInboxPage.notifications.some((notification) => notification.id === fixtureActivityRows[4]?.id)).toBe(true);
    const pagedNotificationIds = [...latestInboxPage.notifications, ...olderInboxPage.notifications].map((notification) => notification.id);
    expect(new Set(pagedNotificationIds).size).toBe(pagedNotificationIds.length);

    let failInboxLoad = true;
    let failOlderInboxLoad = true;
    let failOlderReviewLoad = true;
    let failMarkRead = true;
    const notificationsEndpoint = "**/api/notifications**";
    await page.route(notificationsEndpoint, async (route) => {
      const requestUrl = new URL(route.request().url());
      if (requestUrl.searchParams.has("summary")) {
        await route.continue();
      } else if (route.request().method() === "GET" && requestUrl.searchParams.has("reviewBefore") && failOlderReviewLoad) {
        failOlderReviewLoad = false;
        await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "review queue temporarily unavailable" }) });
      } else if (route.request().method() === "GET" && !requestUrl.searchParams.has("before") && !requestUrl.searchParams.has("reviewBefore") && failInboxLoad) {
        failInboxLoad = false;
        await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "inbox temporarily unavailable" }) });
      } else if (route.request().method() === "GET" && requestUrl.searchParams.has("before") && failOlderInboxLoad) {
        failOlderInboxLoad = false;
        await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "older activity temporarily unavailable" }) });
      } else if (route.request().method() === "POST" && failMarkRead) {
        failMarkRead = false;
        await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "read service temporarily unavailable" }) });
      } else {
        await route.continue();
      }
    });
    await page.goto("/notifications");
    await expect(page.getByRole("heading", { name: "Inbox unavailable" })).toBeVisible();
    await expect(page.locator(".inbox-empty [role=alert]")).toContainText("Could not load your inbox (503)");
    await page.getByRole("button", { name: "Try again" }).click();
    await expect(page.getByRole("heading", { name: "Inbox" })).toBeVisible();
    await expect(page.locator(".inbox-notification-row")).toHaveCount(50);
    await expect(page.getByText(fixtureActivityRows[4]!.title, { exact: true })).toHaveCount(0);
    const reviewRows = page.locator(".inbox-review-row");
    await expect(reviewRows).toHaveCount(20);
    await expect(page.getByText("Showing 20 of 25 pull requests waiting for you", { exact: true })).toBeVisible();
    await expect(page.locator(".inbox-unread-count")).toContainText(`${latestInboxPage.unread} unread`);
    await page.getByRole("button", { name: "Load more review requests" }).click();
    await expect(page.locator(".inbox-review-pagination").getByRole("alert")).toContainText("Could not load older review requests (503)");
    await expect(reviewRows).toHaveCount(20);
    await page.getByRole("button", { name: "Retry loading review requests" }).click();
    await expect(reviewRows).toHaveCount(25);
    await expect(page.getByText("25 pull requests waiting for you", { exact: true })).toBeVisible();
    await expect(reviewRows.first()).toContainText("Review queue fixture 25");
    await expect(reviewRows.last()).toContainText("Review queue fixture 01");
    await expect(page.getByRole("button", { name: "Load more review requests" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Load older notifications" })).toBeVisible();
    await page.getByRole("button", { name: "Load older notifications" }).click();
    await expect(page.locator(".inbox-pagination").getByRole("alert")).toContainText("Could not load older notifications (503)");
    await expect(page.locator(".inbox-notification-row")).toHaveCount(50);
    await page.getByRole("button", { name: "Retry loading older notifications" }).click();
    await expect(page.getByText(fixtureActivityRows[4]!.title, { exact: true })).toBeVisible();
    await expect(page.locator(".inbox-notification-row")).toHaveCount(pagedNotificationIds.length);
    await expect(page.getByRole("button", { name: "Load older notifications" })).toHaveCount(0);
    const cleanupDb = new pg.Client({ connectionString: browserDatabaseUrl() });
    await cleanupDb.connect();
    try {
      await cleanupDb.query("DELETE FROM activities WHERE id = ANY($1::int[])", [fixtureActivityRows.map((activity) => activity.id)]);
      if (fixtureRepositoryId !== undefined) {
        await cleanupDb.query(
          "DELETE FROM pull_requests WHERE repo_id = $1 AND head_branch LIKE 'review-queue-fixture-%'",
          [fixtureRepositoryId],
        );
      }
    } finally {
      await cleanupDb.end();
    }
    await page.goto("/notifications");
    await expect(page.getByRole("heading", { name: "Inbox" })).toBeVisible();
    await expect(page.locator(".inbox-review-row")).toHaveCount(0);
    await captureResponsiveUi(page, "inbox");
    const issueNotifications = page.locator(".inbox-notification-row").filter({ hasText: "Browser-created issue" });
    await expect(issueNotifications).toHaveCount(7);
    await expect(issueNotifications.first()).toContainText("Browser-created issue");
    await page.getByRole("button", { name: "Unread" }).click();
    await expect(page).toHaveURL(/\/notifications\?filter=unread$/);
    await expect(issueNotifications).toHaveCount(7);
    await expectClientRouteTransition(
      page,
      issueNotifications.first(),
      (url) => url.pathname === `/${org}/${repo}/issues/1` && url.searchParams.has("_rsc"),
      async () => await expect(page.getByRole("heading", { name: "Browser-created issue" })).toBeVisible(),
      undefined,
      false,
    );
    await expectClientHistoryNavigation(page, "back", async () => {
      await expect(page).toHaveURL(/\/notifications\?filter=unread$/);
      await expect(page.getByRole("button", { name: "Unread" })).toHaveAttribute("aria-pressed", "true");
      await expect(issueNotifications).toHaveCount(7);
    });
    const unreadBadge = page.locator(".notification-count");
    await expect(unreadBadge).toBeVisible();
    const unreadBadgeBefore = (await unreadBadge.textContent())?.trim();
    await page.getByRole("button", { name: "Mark all read" }).click();
    await expect(page.locator(".inbox-action-error")).toContainText("read service temporarily unavailable");
    await expect(page.getByRole("button", { name: "Unread" })).toHaveAttribute("aria-pressed", "true");
    await expect(issueNotifications).toHaveCount(7);
    await expect(unreadBadge).toHaveText(unreadBadgeBefore ?? "");
    await page.getByRole("button", { name: "Mark all read" }).click();
    await expect(page.getByRole("heading", { name: "No unread notifications" })).toBeVisible();
    await expect(unreadBadge).toHaveCount(0);
    await page.unroute(notificationsEndpoint);
    await page.goto("/notifications?filter=unread");
    await expect(page.getByRole("heading", { name: "No unread notifications" })).toBeVisible();
    await expect(page.locator(".inbox-notification-row")).toHaveCount(0);
    await expect(page.locator(".notification-count")).toHaveCount(0);

    const secondIssueResponse = await page.context().request.post(`${baseURL}/api/${org}/${repo}/issues`, {
      data: { title: "Document artifact checksum verification", description: "Add commands for verifying release artifacts with SHA-256.", kind: "issue", labels: ["docs"] },
    });
    expect(secondIssueResponse.ok()).toBe(true);
    expect(await secondIssueResponse.json()).toMatchObject({ number: 2 });
    await page.goto(`/${org}/${repo}/issues/1`);
    const firstIssueNavigation = page.getByRole("navigation", { name: "Issue navigation" });
    await expect(firstIssueNavigation.getByRole("link", { name: /^Next issue: #2 Document artifact checksum verification$/ })).toBeVisible();
    await expect(firstIssueNavigation.getByRole("link", { name: /^Previous issue:/ })).toHaveCount(0);
    await page.getByRole("button", { name: "Edit", exact: true }).click();
    const firstIssueEditor = page.locator(".card").filter({ has: page.getByRole("button", { name: "Save", exact: true }) });
    await firstIssueEditor.locator("input").fill("Unsaved draft from the first issue");
    await firstIssueEditor.locator("textarea").fill("Unsaved description from the first issue.");
    await page.getByLabel("Write a comment").fill("Unsaved comment from the first issue.");
    await expectClientRouteTransition(
      page,
      firstIssueNavigation.getByRole("link", { name: /^Next issue: #2/ }),
      (url) => url.pathname === `/${org}/${repo}/issues/2` && url.searchParams.has("_rsc"),
      async () => expect(page.getByRole("heading", { name: "Document artifact checksum verification" })).toBeVisible(),
    );
    const secondIssueNavigation = page.getByRole("navigation", { name: "Issue navigation" });
    await expect(secondIssueNavigation.getByRole("link", { name: /^Previous issue: #1 Browser-created issue$/ })).toBeVisible();
    await expect(secondIssueNavigation.getByRole("link", { name: /^Next issue:/ })).toHaveCount(0);
    await expect(page.getByLabel("Write a comment")).toHaveValue("");
    await expect(page.getByRole("button", { name: "Edit", exact: true })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Document artifact checksum verification" })).toBeVisible();
    await page.getByRole("button", { name: "Edit", exact: true }).click();
    const secondIssueEditor = page.locator(".card").filter({ has: page.getByRole("button", { name: "Save", exact: true }) });
    await expect(secondIssueEditor.locator("input")).toHaveValue("Document artifact checksum verification");
    await expect(secondIssueEditor.locator("textarea")).toHaveValue("Add commands for verifying release artifacts with SHA-256.");
    await expect(page.getByText("needs-triage ×", { exact: true })).toHaveCount(0);
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await page.getByRole("button", { name: "Edit", exact: true }).click();
    const secondIssueDraftEditor = page.locator(".card").filter({ has: page.getByRole("button", { name: "Save", exact: true }) });
    await secondIssueDraftEditor.locator("input").fill("Unsaved draft from the second issue");
    await secondIssueDraftEditor.locator("textarea").fill("Unsaved description from the second issue.");
    await page.getByLabel("Write a comment").fill("Unsaved comment from the second issue.");
    await expectClientRouteTransition(
      page,
      secondIssueNavigation.getByRole("link", { name: /^Previous issue: #1/ }),
      (url) => url.pathname === `/${org}/${repo}/issues/1` && url.searchParams.has("_rsc"),
      async () => expect(page.getByRole("heading", { name: "Browser-created issue" })).toBeVisible(),
    );
    await expect(page.getByLabel("Write a comment")).toHaveValue("");
    await expect(page.getByRole("button", { name: "Edit", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Edit", exact: true }).click();
    const firstIssueEditorAfterReturn = page.locator(".card").filter({ has: page.getByRole("button", { name: "Save", exact: true }) });
    await expect(firstIssueEditorAfterReturn.locator("input")).toHaveValue("Browser-created issue");
    await expect(firstIssueEditorAfterReturn.locator("textarea")).toHaveValue("Issue details saved after retry.");
    await expect(page.getByText("needs-triage ×", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Cancel", exact: true }).click();

    const webhookEndpoint = `**/api/${org}/${repo}/hooks`;
    let webhookRetryAllowed = false;
    await page.route(webhookEndpoint, async (route) => {
      if (route.request().method() === "GET" && !webhookRetryAllowed) {
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({ error: "webhook service temporarily unavailable" }),
        });
      } else {
        await route.continue();
      }
    });
    await page.goto(`/${org}/${repo}/settings`);
    await expect(page.locator('p[role="alert"]'))
      .toHaveText("Could not load webhooks: webhook service temporarily unavailable");
    const retryWebhooks = page.getByRole("button", { name: "Retry loading webhooks" });
    await expect(retryWebhooks).toBeEnabled();
    webhookRetryAllowed = true;
    await retryWebhooks.click();
    await expect(page.getByText("No webhooks registered.")).toBeVisible();
    await page.unroute(webhookEndpoint);
    await captureResponsiveUi(page, "repository-settings");
    const protectionInput = page.getByLabel("Protected branch names, separated by commas");
    await protectionInput.fill("main, invalid branch");
    await protectionInput.press("Enter");
    await expect(page.getByText("invalid branch name: invalid branch", { exact: true })).toBeVisible();
    await expect(protectionInput).toHaveValue("main, invalid branch");
    await protectionInput.fill("main, release");
    await expect(page.getByText("invalid branch name: invalid branch", { exact: true })).toHaveCount(0);
    const repoSettingsEndpoint = `**/api/${org}/${repo}/settings`;
    const rejectedProtectionSaves = [
      { status: 403, error: "only org admins can change protection" },
      { status: 503, error: "settings service temporarily unavailable" },
    ];
    await page.route(repoSettingsEndpoint, async (route) => {
      if (route.request().method() === "PUT" && rejectedProtectionSaves.length > 0) {
        const failure = rejectedProtectionSaves.shift()!;
        await route.fulfill({ status: failure.status, contentType: "application/json", body: JSON.stringify({ error: failure.error }) });
      } else {
        await route.continue();
      }
    });
    await page.getByRole("button", { name: "Save protection rules" }).click();
    await expect(page.getByText("only org admins can change protection", { exact: true })).toBeVisible();
    await expect(protectionInput).toHaveValue("main, release");
    await page.getByRole("button", { name: "Save protection rules" }).click();
    await expect(page.getByText("settings service temporarily unavailable", { exact: true })).toBeVisible();
    await expect(protectionInput).toHaveValue("main, release");
    await page.getByRole("button", { name: "Save protection rules" }).click();
    await expect(page.getByText("2 protected")).toBeVisible();
    await page.unroute(repoSettingsEndpoint);

    const profileFixtureDb = new pg.Client({ connectionString: browserDatabaseUrl() });
    await profileFixtureDb.connect();
    let profileFixtureOrgId: number | undefined;
    try {
      const organizationResult = await profileFixtureDb.query(
        "SELECT id, owner_id FROM organizations WHERE slug = $1",
        [org],
      );
      expect(organizationResult.rows).toHaveLength(1);
      profileFixtureOrgId = organizationResult.rows[0]!.id as number;
      const profileFixtureOwnerId = organizationResult.rows[0]!.owner_id as number;
      await profileFixtureDb.query(
        `INSERT INTO repositories (org_id, name, visibility, updated_at)
         SELECT $1, 'profile-private-' || lpad(seed_index::text, 3, '0'), 'private',
           now() + seed_index * interval '1 second'
         FROM generate_series(1, 55) AS seed_index`,
        [profileFixtureOrgId],
      );
      await profileFixtureDb.query(
        `INSERT INTO repositories (org_id, name, visibility, updated_at)
         SELECT $1, 'profile-public-' || lpad(seed_index::text, 3, '0'), 'public',
           now() - interval '1 day' - seed_index * interval '1 second'
         FROM generate_series(1, 31) AS seed_index`,
        [profileFixtureOrgId],
      );
      await profileFixtureDb.query(
        `INSERT INTO activities (repo_id, user_id, type, data, created_at)
         SELECT (SELECT id FROM repositories WHERE org_id = $1 AND name = 'profile-public-031'),
           $2, 'release_published', jsonb_build_object('title', 'Profile activity fixture ' || seed_index),
           now() - seed_index * interval '1 second'
         FROM generate_series(1, 45) AS seed_index
         ORDER BY seed_index`,
        [profileFixtureOrgId, profileFixtureOwnerId],
      );
      await profileFixtureDb.query(
        `INSERT INTO activities (repo_id, user_id, type, data, created_at)
         SELECT (SELECT id FROM repositories WHERE org_id = $1 AND name = 'profile-private-055'),
           $2, 'release_published', jsonb_build_object('title', 'Private profile activity fixture ' || seed_index),
           now() - seed_index * interval '1 second'
         FROM generate_series(1, 5) AS seed_index
         ORDER BY seed_index`,
        [profileFixtureOrgId, profileFixtureOwnerId],
      );

      await page.getByRole("button", { name: `Account menu for ${owner.name}` }).click();
      await page.getByRole("button", { name: "Sign out", exact: true }).click();
      await expect(page).toHaveURL(/\/login$/);
      await page.goto(`/${org}/${repo}/issues/1`);
      await expect(page.getByRole("link", { name: "Sign in to comment" })).toBeVisible();
      await expect(page.getByLabel("Write a comment")).toHaveCount(0);
      await page.goto("/new");
      await expect(page.getByText("Sign in to create a repository.")).toBeVisible();
      await expect(page.getByRole("main").getByRole("link", { name: "Sign in", exact: true }))
        .toHaveAttribute("href", "/login?next=%2Fnew");

      await page.goto(`/u/${owner.handle}`);
      await expect(page.getByRole("heading", { name: owner.name, exact: true })).toBeVisible();
      const profilePublicLinks = page.locator(`a[href^="/${org}/profile-public-"]`);
      const profilePageNames = () => profilePublicLinks.evaluateAll((links) => links.map((link) => link.getAttribute("href")!.split("/").at(-1)!));
      const firstProfilePage = await profilePageNames();
      expect(firstProfilePage).toContain("profile-public-001");
      await expect(page.locator(`a[href^="/${org}/profile-private-"]`)).toHaveCount(0);
      const profilePages = page.getByRole("navigation", { name: "Profile repository pages" });
      await expect(profilePages.getByRole("link", { name: "Older repositories →" })).toBeVisible();
      await profilePages.getByRole("link", { name: "Older repositories →" }).click();
      await expect(page).toHaveURL(/direction=older&cursor=/);
      await expect(profilePublicLinks.filter({ hasText: "profile-public-031" })).toBeVisible();
      const secondProfilePage = await profilePageNames();
      expect(secondProfilePage).toContain("profile-public-031");
      const allProfileRepos = [...firstProfilePage, ...secondProfilePage].sort();
      expect(new Set(allProfileRepos).size).toBe(31);
      expect(allProfileRepos).toEqual(Array.from({ length: 31 }, (_, index) => `profile-public-${String(index + 1).padStart(3, "0")}`));
      await expect(page.locator(`a[href^="/${org}/profile-private-"]`)).toHaveCount(0);
      await profilePages.getByRole("link", { name: "← Newer repositories" }).click();
      await expect(page).toHaveURL(/direction=newer&cursor=/);
      await expect(profilePublicLinks.first()).toBeVisible();
      await expect.poll(profilePageNames).toEqual(firstProfilePage);

      const profileActivityRows = page.locator(".profile-activity-row");
      await expect(profileActivityRows).toHaveCount(20);
      await expect(profileActivityRows.first()).toContainText("Profile activity fixture 45");
      await expect(page.getByText(/Private profile activity fixture/)).toHaveCount(0);
      const profileActivityPages = page.getByRole("navigation", { name: "Profile activity pages" });
      await profileActivityPages.getByRole("link", { name: "Older activity →" }).click();
      await expect(page).toHaveURL(/activityBefore=\d+/);
      const olderActivityUrl = new URL(page.url());
      expect(olderActivityUrl.searchParams.get("direction")).toBe("newer");
      expect(olderActivityUrl.searchParams.has("cursor")).toBe(true);
      await expect(profileActivityRows).toHaveCount(20);
      await expect(profileActivityRows.first()).toContainText("Profile activity fixture 25");
      await expect(profileActivityRows.last()).toContainText("Profile activity fixture 6");
      await expect(page.getByText(/Private profile activity fixture/)).toHaveCount(0);
      await page.getByRole("navigation", { name: "Profile activity pages" })
        .getByRole("link", { name: "Older activity →" }).click();
      await expect(page).toHaveURL(/activityBefore=\d+/);
      await expect(page.getByText("Profile activity fixture 5", { exact: true })).toBeVisible();
      await expect(page.getByText("Profile activity fixture 1", { exact: true })).toBeVisible();
      await expect(page.getByText(/Private profile activity fixture/)).toHaveCount(0);
      await page.getByRole("navigation", { name: "Profile activity pages" })
        .getByRole("link", { name: "← Newer activity" }).click();
      await expect(page).toHaveURL(/activityAfter=\d+/);
      const newerActivityUrl = new URL(page.url());
      expect(newerActivityUrl.searchParams.get("direction")).toBe("newer");
      expect(newerActivityUrl.searchParams.has("cursor")).toBe(true);
      await expect(profileActivityRows.first()).toContainText("Profile activity fixture 25");
      await expect(profileActivityRows.last()).toContainText("Profile activity fixture 6");
    } finally {
      if (profileFixtureOrgId !== undefined) {
        await profileFixtureDb.query(
          "DELETE FROM repositories WHERE org_id = $1 AND (name LIKE 'profile-private-%' OR name LIKE 'profile-public-%')",
          [profileFixtureOrgId],
        );
      }
      await profileFixtureDb.end();
    }
  });

  test("opens a pull request, approves it as a reviewer, and merges it", async ({ page, browser }) => {
    test.setTimeout(300_000);
    await ensurePullRequestFixture(page);
    await pushFeatureBranch();

    await page.goto(`/${org}/${repo}/commits`);
    const compareLink = page.getByRole("link", { name: "Compare" });
    await expectClientRouteTransition(
      page,
      compareLink,
      (url) => url.pathname === `/${org}/${repo}/compare` && url.searchParams.has("_rsc"),
      async () => expect(page.getByRole("heading", { name: "Compare" })).toBeVisible(),
    );
    const baseBranch = page.getByRole("combobox", { name: "base branch" });
    await baseBranch.fill("main");
    await page.getByRole("option", { name: "main", exact: true }).click();
    const headBranch = page.getByRole("combobox", { name: "compare branch" });
    await headBranch.fill("feature-browser");
    await page.getByRole("option", { name: "feature-browser", exact: true }).click();
    const compareButton = page.getByRole("button", { name: "Compare", exact: true });
    await expectClientRouteTransition(
      page,
      compareButton,
      (url) => url.pathname === `/${org}/${repo}/compare` && url.searchParams.get("base") === "main"
        && url.searchParams.get("head") === "feature-browser" && url.searchParams.has("_rsc"),
      async () => {
        await expect(page).toHaveURL(new RegExp(`/${org}/${repo}/compare\\?base=main&head=feature-browser$`));
        await expect(page.getByText("Add browser-reviewed change", { exact: true })).toBeVisible();
        await expect(page.getByText("reviewed-change.txt", { exact: true })).toBeVisible();
      },
      async () => compareButton.click(),
    );
    await expectClientHistoryNavigation(page, "back", async () => {
      await expect(page).toHaveURL(new RegExp(`/${org}/${repo}/compare$`));
      await expect(baseBranch).toHaveValue("main");
      await expect(headBranch).toHaveValue("feature-browser");
    });
    await expectClientHistoryNavigation(page, "forward", async () => {
      await expect(page).toHaveURL(new RegExp(`/${org}/${repo}/compare\\?base=main&head=feature-browser$`));
      await expect(page.getByText("reviewed-change.txt", { exact: true })).toBeVisible();
    });

    await page.goto(`/${org}/${repo}?ref=main&path=src`);
    await page.getByRole("button", { name: "Select branch, current main" }).click();
    await page.getByRole("searchbox", { name: "Search branches" }).fill("feature-browser");
    await page.evaluate(() => {
      const dispatchEvent = window.dispatchEvent.bind(window);
      let suppressNextRepositoryRender = true;
      window.dispatchEvent = (event: Event) => {
        if (suppressNextRepositoryRender && event.type === "forge:repo-route-rendered") {
          suppressNextRepositoryRender = false;
          return true;
        }
        return dispatchEvent(event);
      };
    });
    let branchFallbackDocuments = 0;
    const countBranchFallbackDocuments = (request: import("@playwright/test").Request) => {
      const requestUrl = new URL(request.url());
      if (request.isNavigationRequest() && request.resourceType() === "document"
        && requestUrl.pathname === `/${org}/${repo}` && requestUrl.searchParams.get("ref") === "feature-browser") {
        branchFallbackDocuments++;
      }
    };
    page.on("request", countBranchFallbackDocuments);
    try {
      await expectClientRouteTransition(
        page,
        page.getByRole("option", { name: "feature-browser" }),
        (url) => url.pathname === `/${org}/${repo}` && url.searchParams.get("ref") === "feature-browser" && url.searchParams.has("_rsc"),
        async () => {
          await expect(page).toHaveURL(new RegExp(`/${org}/${repo}\\?ref=feature-browser&path=src$`));
          await expect(page.locator(".file-tree-row").filter({ hasText: "engine.ts" })).toBeVisible();
        },
      );
    } finally {
      page.off("request", countBranchFallbackDocuments);
    }
    expect(branchFallbackDocuments).toBe(1);
    await expectClientHistoryNavigation(page, "back", async () => {
      await expect(page).toHaveURL(new RegExp(`/${org}/${repo}\\?ref=main&path=src$`));
      await expect(page.getByRole("button", { name: "Select branch, current main" })).toBeVisible();
    });
    await page.getByRole("button", { name: "Select branch, current main" }).click();
    await page.getByRole("searchbox", { name: "Search branches" }).fill("feature-browser");
    await expectClientRouteTransition(
      page,
      page.getByRole("option", { name: "feature-browser" }),
      (url) => url.pathname === `/${org}/${repo}` && url.searchParams.get("ref") === "feature-browser" && url.searchParams.has("_rsc"),
      async () => {
        await expect(page).toHaveURL(new RegExp(`/${org}/${repo}\\?ref=feature-browser&path=src$`));
        await expect(page.locator(".file-tree-row").filter({ hasText: "engine.ts" })).toBeVisible();
      },
    );
    await expectClientHistoryNavigation(page, "back", async () => {
      await expect(page).toHaveURL(new RegExp(`/${org}/${repo}\\?ref=main&path=src$`));
      await expect(page.getByRole("button", { name: "Select branch, current main" })).toBeVisible();
    });
    await expectClientHistoryNavigation(page, "forward", async () => {
      await expect(page).toHaveURL(new RegExp(`/${org}/${repo}\\?ref=feature-browser&path=src$`));
      await expect(page.locator(".file-tree-row").filter({ hasText: "engine.ts" })).toBeVisible();
    });

    reviewerContext = await browser.newContext({ baseURL });
    const reviewerPage = await reviewerContext.newPage();
    await register(reviewerPage, reviewer);

    const membersEndpoint = `**/api/orgs/${org}/members`;
    await page.goto(`/${org}`);
    const membersPanel = page.getByRole("region", { name: "Members" });
    const ownerRow = membersPanel.locator(".divide-y > div").filter({ hasText: `@${owner.handle}` });
    await expect(ownerRow).toContainText("admin · owner");
    await expect(ownerRow.getByRole("combobox")).toHaveCount(0);
    await expect(ownerRow.getByRole("button", { name: "Remove" })).toHaveCount(0);
    const rosterResponse = await page.context().request.get(`${baseURL}/api/orgs/${org}/members`);
    expect(rosterResponse.ok()).toBe(true);
    const roster = await rosterResponse.json() as { members: Array<{ userId: number; isOwner: boolean }> };
    const ownerMember = roster.members.find((member) => member.isOwner);
    if (!ownerMember) throw new Error("The organization roster must identify its owner.");
    const ownerRoleResponse = await page.context().request.patch(`${baseURL}/api/orgs/${org}/members`, {
      data: { userId: ownerMember.userId, role: "write" },
    });
    expect(ownerRoleResponse.status()).toBe(400);
    expect(await ownerRoleResponse.json()).toEqual({ error: "cannot change the org owner's role" });
    const ownerRemovalResponse = await page.context().request.delete(`${baseURL}/api/orgs/${org}/members`, {
      data: { userId: ownerMember.userId },
    });
    expect(ownerRemovalResponse.status()).toBe(400);
    expect(await ownerRemovalResponse.json()).toEqual({ error: "cannot remove the org owner" });

    await page.getByPlaceholder("Add member by handle (e.g. grace)").fill(reviewer.handle);
    await page.getByRole("button", { name: "Add member" }).click();
    await expect(page.getByText(`@${reviewer.handle}`, { exact: true })).toBeVisible();

    await page.addInitScript((targetPath) => {
      const NativeEventSource = window.EventSource;
      type LogHarnessSource = {
        open: () => void;
        fail: () => void;
        emitLog: (data: { id: number; level: "info" | "warn" | "error"; message: string }) => void;
      };
      const sources: LogHarnessSource[] = [];
      class InterceptedEventSource {
        url: string;
        readyState: number = NativeEventSource.CONNECTING;
        onerror: ((event: Event) => unknown) | null = null;
        private listeners = new Map<string, Array<EventListenerOrEventListenerObject>>();
        constructor(url: string | URL, init?: EventSourceInit) {
          this.url = String(url);
          if (new URL(this.url, window.location.href).pathname !== targetPath) {
            return new NativeEventSource(url, init) as unknown as InterceptedEventSource;
          }
          this.readyState = NativeEventSource.CONNECTING;
          sources.push(this as unknown as LogHarnessSource);
        }
        addEventListener(type: string, listener: EventListenerOrEventListenerObject) {
          const registered = this.listeners.get(type) ?? [];
          registered.push(listener);
          this.listeners.set(type, registered);
        }
        close() {
          this.readyState = NativeEventSource.CLOSED;
        }
        open() {
          this.readyState = NativeEventSource.OPEN;
          this.fire("open");
        }
        fail() {
          this.readyState = NativeEventSource.CONNECTING;
          this.fire("error");
          this.onerror?.(new Event("error"));
        }
        emitLog(data: { id: number; level: "info" | "warn" | "error"; message: string }) {
          this.fire("log", data);
        }
        private fire(type: string, data?: unknown) {
          const event = type === "log"
            ? new MessageEvent(type, { data: JSON.stringify(data) })
            : new Event(type);
          for (const listener of this.listeners.get(type) ?? []) {
            if (typeof listener === "function") listener.call(this as unknown as EventTarget, event);
            else listener.handleEvent(event);
          }
        }
      }
      Object.assign(InterceptedEventSource, {
        CONNECTING: NativeEventSource.CONNECTING,
        OPEN: NativeEventSource.OPEN,
        CLOSED: NativeEventSource.CLOSED,
      });
      Object.defineProperty(window, "EventSource", {
        configurable: true,
        writable: true,
        value: InterceptedEventSource as unknown as typeof EventSource,
      });
      (window as Window & { __forgeLogEventSources?: LogHarnessSource[] }).__forgeLogEventSources = sources;
    }, `/api/sse/${org}/${repo}/pr-1`);
    await page.goto(`/${org}/${repo}/pulls/new?base=main&head=feature-browser`);
    await captureResponsiveUi(page, "new-pull-request");
    const newPrBase = page.getByRole("combobox", { name: "base branch" });
    await expect(newPrBase).toHaveValue("main");
    await newPrBase.fill("main");
    await page.getByRole("option", { name: "main", exact: true }).click();
    const newPrHead = page.getByRole("combobox", { name: "head branch" });
    await expect(newPrHead).toHaveValue("feature-browser");
    await newPrHead.fill("feature-browser");
    await page.getByRole("option", { name: "feature-browser", exact: true }).click();
    await expect(page.getByRole("link", { name: /Review branch comparison/ })).toBeVisible();
    await page.getByPlaceholder("Merge feature X into main").fill("Browser pull request");
    await page.getByLabel("Description").fill("Initial pull request context.");
    const newPrEndpoint = `**/api/${org}/${repo}/pulls/new`;
    let prCreateAttempts = 0;
    let prRetryBody: Record<string, unknown> | undefined;
    await page.route(newPrEndpoint, async (route) => {
      if (route.request().method() === "POST") {
        if (prCreateAttempts++ === 0) {
          await route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "Temporary pull request failure." }) });
        } else {
          prRetryBody = route.request().postDataJSON() as Record<string, unknown>;
          await route.continue();
        }
      } else {
        await route.continue();
      }
    });
    await page.getByRole("button", { name: "Create pull request" }).click();
    await expect(page.locator(".new-pr-error")).toHaveText("Temporary pull request failure.");
    await expect(page.getByLabel("Title")).toHaveValue("Browser pull request");
    await expect(page.getByLabel("Description")).toHaveValue("Initial pull request context.");
    await page.getByLabel("Description").fill("Corrected pull request context after retry.\n\n- Preserved after a failure\n- **Ready for review**");
    await expect(page.locator(".new-pr-error")).toHaveCount(0);
    await page.getByRole("button", { name: "Create pull request" }).click();
    await expect(page).toHaveURL(new RegExp(`/${org}/${repo}/pulls/1$`));
    expect(prCreateAttempts).toBe(2);
    expect(prRetryBody).toMatchObject({
      title: "Browser pull request",
      head: "feature-browser",
      base: "main",
      description: "Corrected pull request context after retry.\n\n- Preserved after a failure\n- **Ready for review**",
    });
    await page.unroute(newPrEndpoint);
    const prDescription = page.getByRole("region", { name: "Description" });
    await expect(prDescription.getByText("Corrected pull request context after retry.", { exact: true })).toBeVisible();
    await expect(prDescription.getByRole("listitem")).toHaveCount(2);
    await expect(prDescription.getByRole("listitem").nth(1).locator("strong")).toHaveText("Ready for review");
    await expect(page.locator(".repo-tab-count-announcement")).toHaveText("Open pull request count is now 1.");
    await expect(page.getByRole("navigation", { name: "Repository navigation" }).getByRole("link", { name: "Pull requests 1 open" })).toBeVisible();

    const prActionAlert = page.locator('[data-pr-actions-ready="true"] [role="alert"]');
    let commentAttempts = 0;
    const commentEndpoint = `**/${org}/${repo}/pulls/1/comments`;
    await page.route(commentEndpoint, async (route) => {
      if (route.request().method() === "POST" && commentAttempts++ === 0) {
        await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "comment service temporarily unavailable" }) });
      } else {
        await route.continue();
      }
    });
    await page.getByRole("button", { name: "Comment", exact: true }).click();
    const commentField = page.getByPlaceholder("Leave a comment…");
    await commentField.fill("Browser comment preserved for retry.");
    await page.getByRole("button", { name: "Comment", exact: true }).last().click();
    await expect(prActionAlert).toHaveText("comment service temporarily unavailable");
    await expect(commentField).toHaveValue("Browser comment preserved for retry.");
    await page.getByRole("button", { name: "Comment", exact: true }).last().click();
    await expect(commentField).toHaveCount(0);
    expect(commentAttempts).toBe(2);
    await page.unroute(commentEndpoint);

    const inlineTrigger = page.getByRole("button", { name: /^Add inline comment to line \d+$/ }).first();
    await expect(inlineTrigger).toBeVisible();
    await inlineTrigger.click();
    const inlineField = page.getByRole("textbox", { name: /^Comment on .+, line \d+$/ }).first();
    const inlineComposer = page.locator(".diff-comment-composer").filter({ has: inlineField });
    await expect(inlineField).toBeFocused();
    await inlineComposer.getByRole("button", { name: "Cancel" }).click();
    await expect(inlineField).toHaveCount(0);
    await expect(inlineTrigger).toBeFocused();

    let inlineCommentAttempts = 0;
    let inlineCommentRetryBody: Record<string, unknown> | undefined;
    await page.route(commentEndpoint, async (route) => {
      if (route.request().method() === "POST" && inlineCommentAttempts++ === 0) {
        await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "inline comment service temporarily unavailable" }) });
      } else {
        inlineCommentRetryBody = route.request().postDataJSON() as Record<string, unknown>;
        await route.continue();
      }
    });
    await inlineTrigger.click();
    await inlineField.fill("Inline comment preserved for retry.");
    await inlineComposer.getByRole("button", { name: "Comment", exact: true }).click();
    await expect(inlineComposer.getByRole("alert")).toHaveText("inline comment service temporarily unavailable");
    await expect(inlineField).toHaveValue("Inline comment preserved for retry.");
    const inlineRetryResponse = page.waitForResponse((response) => (
      response.url().endsWith(`/${org}/${repo}/pulls/1/comments`)
      && response.request().method() === "POST"
    ));
    const inlineCommentRefresh = page.waitForResponse((response) => {
      const responseUrl = new URL(response.url());
      return responseUrl.pathname === `/${org}/${repo}/pulls/1`
        && responseUrl.searchParams.has("_rsc")
        && response.status() === 200;
    });
    await inlineComposer.getByRole("button", { name: "Comment", exact: true }).click();
    const inlineRetryResult = await inlineRetryResponse;
    expect(inlineRetryResult.status()).toBe(200);
    expect(inlineCommentRetryBody).toMatchObject({
      body: "Inline comment preserved for retry.",
      path: "reviewed-change.txt",
      line: 1,
      side: "new",
    });
    await inlineCommentRefresh;
    await expect(page.getByText("Inline comment preserved for retry.", { exact: true })).toBeVisible();
    await expect(inlineComposer).toHaveCount(0);
    await expect(inlineTrigger).toBeFocused();
    await expect(page.getByRole("status").filter({ hasText: "Inline comment posted." })).toBeAttached();
    expect(inlineCommentAttempts).toBe(2);
    await page.unroute(commentEndpoint);
    await page.reload();
    await expect(page.getByText("Inline comment preserved for retry.", { exact: true })).toBeVisible();

    let expiredInlineCommentAttempts = 0;
    await page.route(commentEndpoint, async (route) => {
      if (route.request().method() === "POST") {
        expiredInlineCommentAttempts++;
        await route.fulfill({ status: 401, contentType: "application/json", body: JSON.stringify({ error: "session expired" }) });
      } else {
        await route.continue();
      }
    });
    await inlineTrigger.click();
    const expiredInlineDraft = "Keep this inline comment after session expiry.";
    await inlineField.fill(expiredInlineDraft);
    await inlineComposer.getByRole("button", { name: "Comment", exact: true }).click();
    const expiredInlineAlert = inlineComposer.getByRole("alert");
    await expect(expiredInlineAlert).toContainText("Your session ended. This comment was not saved.");
    await expect(expiredInlineAlert.getByRole("link", { name: "Sign in to continue" }))
      .toHaveAttribute("href", `/login?next=${encodeURIComponent(`/${org}/${repo}/pulls/1`)}`);
    await expect(inlineField).toHaveValue(expiredInlineDraft);
    await expect(inlineComposer.getByRole("button", { name: "Comment", exact: true })).toBeDisabled();
    expect(expiredInlineCommentAttempts).toBe(1);

    await page.unroute(commentEndpoint);
    await page.reload();
    const replyTrigger = page.getByRole("button", { name: "Reply to inline comment" }).first();
    await replyTrigger.click();
    const replyField = page.getByRole("textbox", { name: "Write an inline reply" }).first();
    const replyComposer = page.locator(".diff-comment-composer").filter({ has: replyField });
    const expiredReplyDraft = "Keep this inline reply after session expiry.";
    await replyField.fill(expiredReplyDraft);
    await page.route(commentEndpoint, async (route) => {
      if (route.request().method() === "POST") {
        await route.fulfill({ status: 401, contentType: "application/json", body: JSON.stringify({ error: "session expired" }) });
      } else {
        await route.continue();
      }
    });
    await replyComposer.getByRole("button", { name: "Comment", exact: true }).click();
    const expiredReplyAlert = replyComposer.getByRole("alert");
    await expect(expiredReplyAlert).toContainText("Your session ended. This comment was not saved.");
    await expect(expiredReplyAlert.getByRole("link", { name: "Sign in to continue" }))
      .toHaveAttribute("href", `/login?next=${encodeURIComponent(`/${org}/${repo}/pulls/1`)}`);
    await expect(replyField).toHaveValue(expiredReplyDraft);
    await expect(replyComposer.getByRole("button", { name: "Comment", exact: true })).toBeDisabled();
    await page.unroute(commentEndpoint);
    await page.reload();

    const threadEndpoint = `**/api/${org}/${repo}/pulls/1/threads`;
    let threadResolutionAttempts = 0;
    await page.route(threadEndpoint, async (route) => {
      if (route.request().method() === "POST" && threadResolutionAttempts++ === 0) {
        await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "thread service temporarily unavailable" }) });
      } else {
        await route.continue();
      }
    });
    const resolveThreadButton = page.getByRole("button", { name: "Resolve", exact: true }).first();
    await expect(resolveThreadButton).toBeVisible({ timeout: 5_000 });
    await resolveThreadButton.click();
    await expect(page.getByRole("alert").filter({ hasText: "thread service temporarily unavailable" })).toHaveText("thread service temporarily unavailable");
    await resolveThreadButton.click();
    await expect(page.getByRole("status").filter({ hasText: "Conversation resolved." })).toBeAttached();
    await expect(page.getByRole("button", { name: "Reopen", exact: true }).first()).toBeVisible();
    await page.reload();
    await expect(page.getByRole("button", { name: "Reopen", exact: true }).first()).toBeVisible();

    await page.getByRole("button", { name: "Reopen", exact: true }).first().click();
    await expect(page.getByRole("status").filter({ hasText: "Conversation reopened." })).toBeAttached();
    await expect(page.getByRole("button", { name: "Resolve", exact: true }).first()).toBeVisible();
    await page.reload();
    await expect(page.getByRole("button", { name: "Resolve", exact: true }).first()).toBeVisible();
    expect(threadResolutionAttempts).toBe(3);
    await page.unroute(threadEndpoint);

    await page.goto(`/${org}/${repo}/pulls`);
    await expect(page.getByRole("heading", { name: "Pull requests" })).toBeVisible();
    await expect(page.locator(".pull-list-row")).toContainText("Browser pull request");
    await expect(page.locator(".pull-status-pill")).toHaveText("Open");
    await captureResponsiveUi(page, "pull-request-list");
    const pullFilters = page.getByRole("navigation", { name: "Pull request filters" });
    await pullFilters.getByRole("link", { name: /Closed/ }).click();
    await expect(page).toHaveURL(/state=closed/);
    await expect(page.locator(".pull-list-empty")).toContainText("No pull requests match these filters");
    await page.getByRole("link", { name: "Clear pull request filters" }).click();
    await expect(page.locator(".pull-list-row")).toContainText("Browser pull request");
    const prDetailPath = `/${org}/${repo}/pulls/1`;
    const validPrRscResponse = page.waitForResponse((response) => {
      const responseUrl = new URL(response.url());
      return responseUrl.pathname === prDetailPath && responseUrl.searchParams.has("_rsc");
    });
    let validRscFallbackNavigations = 0;
    const trackValidRscFallback = (request: import("@playwright/test").Request) => {
      if (request.isNavigationRequest() && request.resourceType() === "document") validRscFallbackNavigations++;
    };
    const urlCommitBlockDisabledKey = "forge-pr-url-commit-blocked:disabled";
    // Next captures the History methods during boot, so arm the blocker before reloading.
    await page.addInitScript(({ targetPath, sourcePath, disabledKey }) => {
      if (window.location.pathname !== sourcePath || window.sessionStorage.getItem(disabledKey) === "true") return;
      const originalPushState = window.history.pushState.bind(window.history);
      const originalReplaceState = window.history.replaceState.bind(window.history);
      const blocksTarget = (url?: string | URL | null) => Boolean(url)
        && new URL(String(url), window.location.href).pathname === targetPath;
      window.history.pushState = ((state: unknown, title: string, url?: string | URL | null) => {
        if (!blocksTarget(url)) originalPushState(state, title, url);
      }) as History["pushState"];
      window.history.replaceState = ((state: unknown, title: string, url?: string | URL | null) => {
        if (!blocksTarget(url)) originalReplaceState(state, title, url);
      }) as History["replaceState"];
    }, {
      targetPath: prDetailPath,
      sourcePath: `/${org}/${repo}/pulls`,
      disabledKey: urlCommitBlockDisabledKey,
    });
    await page.goto(`/${org}/${repo}/pulls`);
    await expect(page.locator(".pull-list-row")).toContainText("Browser pull request");
    // Re-arm after Next has initialized so a later history shim cannot replace the blocker.
    await page.evaluate(({ targetPath }) => {
      const originalPushState = window.history.pushState.bind(window.history);
      const originalReplaceState = window.history.replaceState.bind(window.history);
      const blocksTarget = (url?: string | URL | null) => Boolean(url)
        && new URL(String(url), window.location.href).pathname === targetPath;
      window.history.pushState = ((state: unknown, title: string, url?: string | URL | null) => {
        if (!blocksTarget(url)) originalPushState(state, title, url);
      }) as History["pushState"];
      window.history.replaceState = ((state: unknown, title: string, url?: string | URL | null) => {
        if (!blocksTarget(url)) originalReplaceState(state, title, url);
      }) as History["replaceState"];
    }, { targetPath: prDetailPath });
    page.on("request", trackValidRscFallback);
    await page.locator(".pull-list-row").click();
    const validRsc = await validPrRscResponse;
    expect(validRsc.status()).toBe(200);
    expect(validRsc.headers()["content-type"]).toContain("text/x-component");
    await expect(page).toHaveURL(new RegExp(`/${org}/${repo}/pulls$`));
    await expect(page).toHaveURL(new RegExp(`/${org}/${repo}/pulls/1$`), { timeout: 8_000 });
    await expect(page.getByRole("heading", { name: "Browser pull request" })).toBeVisible();
    expect(validRscFallbackNavigations).toBe(1);
    await page.evaluate(({ disabledKey }) => {
      window.sessionStorage.setItem(disabledKey, "true");
    }, { disabledKey: urlCommitBlockDisabledKey });
    page.off("request", trackValidRscFallback);
    await page.goto(`/${org}/${repo}/pulls`);
    await expect(page.locator(".pull-list-row")).toContainText("Browser pull request");
    let interruptedPrRoute = false;
    const interruptPrRoute = async (route: Route) => {
      const requestUrl = new URL(route.request().url());
      if (!interruptedPrRoute && requestUrl.pathname === `/${org}/${repo}/pulls/1` && requestUrl.searchParams.has("_rsc")) {
        interruptedPrRoute = true;
        await route.abort();
      } else {
        await route.continue();
      }
    };
    await page.route("**/*", interruptPrRoute);
    let prDetailDocumentNavigations = 0;
    const trackPrDetailDocumentNavigation = (request: import("@playwright/test").Request) => {
      if (request.isNavigationRequest() && request.resourceType() === "document") prDetailDocumentNavigations++;
    };
    page.on("request", trackPrDetailDocumentNavigation);
    await expectClientRouteTransition(
      page,
      page.locator(".pull-list-row"),
      (url) => url.pathname === `/${org}/${repo}/pulls/1` && url.searchParams.has("_rsc"),
      async () => expect(page.getByRole("heading", { name: "Browser pull request" })).toBeVisible(),
      undefined,
      false,
    );
    page.off("request", trackPrDetailDocumentNavigation);
    expect(interruptedPrRoute).toBe(true);
    expect(prDetailDocumentNavigations).toBe(1);
    await page.unroute("**/*", interruptPrRoute);

    await reviewerPage.goto(`/${org}/${repo}/pulls/1`);
    await expect(reviewerPage.locator('[data-pr-actions-ready="true"]')).toBeAttached();
    let failApproval = true;
    const approvalEndpoint = `**/api/${org}/${repo}/pulls/1/approvals`;
    await reviewerPage.route(approvalEndpoint, async (route) => {
      if (route.request().method() === "POST" && failApproval) {
        failApproval = false;
        await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "review service temporarily unavailable" }) });
      } else {
        await route.continue();
      }
    });
    const reviewerActionAlert = reviewerPage.locator('[data-pr-actions-ready="true"] [role="alert"]');
    await reviewerPage.getByRole("button", { name: "Approve" }).click();
    await expect(reviewerActionAlert).toHaveText("review service temporarily unavailable");
    await expect(reviewerPage.getByText(`✓ ${reviewer.name}`, { exact: true })).toHaveCount(0);
    const approvalResponse = reviewerPage.waitForResponse((response) =>
      response.request().method() === "POST" && response.url().endsWith(`/api/${org}/${repo}/pulls/1/approvals`),
    );
    await reviewerPage.getByRole("button", { name: "Approve" }).click();
    const approved = await approvalResponse;
    expect(approved.ok()).toBe(true);
    expect(await approved.json()).toMatchObject({
      ok: true,
      state: "approved",
      approval: { state: "approved", by: reviewer.name, handle: reviewer.handle },
    });
    await reviewerPage.unroute(approvalEndpoint);
    await expect(reviewerPage.getByText(`✓ ${reviewer.name}`, { exact: true })).toBeVisible();
    await expect(reviewerPage.getByRole("status").filter({ hasText: "Your review was recorded as approved." }))
      .toHaveText("Your review was recorded as approved.");

    const approvalScopeRepo = "approval-scope";
    const approvalScopeCreation = await page.context().request.post(`${baseURL}/api/repos`, {
      data: { orgSlug: org, name: approvalScopeRepo, description: "Approval state isolation fixture", visibility: "public" },
    });
    expect(approvalScopeCreation.ok(), `approval scope repository returned HTTP ${approvalScopeCreation.status()}`).toBe(true);
    approvalScopeDir = await mkdtemp(path.join(tmpdir(), "forge-browser-approval-scope-"));
    await exec("git", ["init", "-b", "main", approvalScopeDir]);
    await writeFile(path.join(approvalScopeDir, "README.md"), "Approval scope fixture.\n");
    await exec("git", ["-C", approvalScopeDir, "add", "README.md"]);
    await exec("git", ["-C", approvalScopeDir, "-c", "user.name=Browser Owner", "-c", "user.email=browser-owner@example.test", "commit", "-m", "Initialize approval scope fixture"]);
    const approvalScopeUrl = authenticatedGitUrl(approvalScopeRepo);
    await exec("git", ["-C", approvalScopeDir, "push", approvalScopeUrl, "HEAD:main"], { env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
    await exec("git", ["-C", approvalScopeDir, "checkout", "-b", "review-target"]);
    await writeFile(path.join(approvalScopeDir, "review-target.txt"), "A separate repository has an independent approval.\n");
    await exec("git", ["-C", approvalScopeDir, "add", "review-target.txt"]);
    await exec("git", ["-C", approvalScopeDir, "-c", "user.name=Browser Owner", "-c", "user.email=browser-owner@example.test", "commit", "-m", "Add review target"]);
    await exec("git", ["-C", approvalScopeDir, "push", approvalScopeUrl, "HEAD:review-target"], { env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
    const approvalScopePull = await page.context().request.post(`${baseURL}/api/${org}/${approvalScopeRepo}/pulls/new`, {
      data: { head: "review-target", base: "main", title: "Independent approval scope" },
    });
    expect(approvalScopePull.ok(), `approval scope pull request returned HTTP ${approvalScopePull.status()}`).toBe(true);
    expect(await approvalScopePull.json()).toMatchObject({ number: 1 });
    let releaseDelayedApproval: () => void = () => {};
    let notifyDelayedApprovalStarted: () => void = () => {};
    const delayedApprovalGate = new Promise<void>((resolve) => { releaseDelayedApproval = resolve; });
    const delayedApprovalStarted = new Promise<void>((resolve) => { notifyDelayedApprovalStarted = resolve; });
    await reviewerPage.route(approvalEndpoint, async (route) => {
      if (route.request().method() === "POST" && route.request().postDataJSON()?.state === "changes_requested") {
        notifyDelayedApprovalStarted();
        await delayedApprovalGate;
      }
      await route.continue();
    });
    const delayedApprovalResponse = reviewerPage.waitForResponse((response) =>
      response.request().method() === "POST" && response.url().endsWith(`/api/${org}/${repo}/pulls/1/approvals`),
    );
    await reviewerPage.getByRole("button", { name: "Request changes" }).click();
    await delayedApprovalStarted;
    await reviewerPage.getByRole("button", { name: "Open command palette" }).click();
    const approvalScopePalette = reviewerPage.getByPlaceholder(/Jump to/);
    await approvalScopePalette.fill(approvalScopeRepo);
    await reviewerPage.getByRole("option", { name: new RegExp(`^${org}/${approvalScopeRepo} code$`) }).click();
    await expect(reviewerPage).toHaveURL(new RegExp(`/${org}/${approvalScopeRepo}$`));
    await reviewerPage.getByRole("navigation", { name: "Repository navigation" }).getByRole("link", { name: /Pull requests/ }).click();
    await reviewerPage.locator(".pull-list-row").filter({ hasText: "Independent approval scope" }).click();
    await expect(reviewerPage).toHaveURL(new RegExp(`/${org}/${approvalScopeRepo}/pulls/1$`));
    await expect(reviewerPage.getByText(`✓ ${reviewer.name}`, { exact: true })).toHaveCount(0);
    releaseDelayedApproval();
    const delayedApproval = await delayedApprovalResponse;
    expect(delayedApproval.ok()).toBe(true);
    await expect(reviewerPage.getByText(`⚠ ${reviewer.name}`, { exact: true })).toHaveCount(0);
    await reviewerPage.unroute(approvalEndpoint);

    // The intentionally delayed change request did reach the original PR.
    // Restore the review before exercising its protected merge workflow.
    await reviewerPage.goto(`/${org}/${repo}/pulls/1`);
    const restoredApprovalResponse = reviewerPage.waitForResponse((response) =>
      response.request().method() === "POST" && response.url().endsWith(`/api/${org}/${repo}/pulls/1/approvals`),
    );
    await reviewerPage.getByRole("button", { name: "Approve" }).click();
    const restoredApproval = await restoredApprovalResponse;
    expect(restoredApproval.ok()).toBe(true);
    await expect(reviewerPage.getByText(`✓ ${reviewer.name}`, { exact: true })).toBeVisible();

    await expect(page.getByRole("region", { name: "Pull request checks" })).toBeVisible();
    const buildLogs = page.locator("details.live-logs");
    await expect(buildLogs.locator("summary")).toContainText("Build and job logs");
    await captureResponsiveUi(page, "pull-request-detail");
    const logsInitiallyOpen = await buildLogs.evaluate((element) => (element as HTMLDetailsElement).open);
    if (logsInitiallyOpen) await buildLogs.locator("summary").click();
    await expect(buildLogs).not.toHaveAttribute("open");
    await buildLogs.locator("summary").click();
    await expect(buildLogs).toHaveAttribute("open", "");
    const logSummary = buildLogs.locator("summary");
    await expect(buildLogs.locator(".live-logs-status")).toHaveAttribute("role", "status");
    await expect(buildLogs.locator(".live-logs-status")).toHaveAttribute("aria-atomic", "true");
    await logSummary.focus();
    await page.keyboard.press("Space");
    await expect(buildLogs).not.toHaveAttribute("open");
    await expect(logSummary).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(buildLogs).toHaveAttribute("open", "");
    await page.setViewportSize({ width: 320, height: 900 });
    await expect.poll(() => logSummary.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
    await page.setViewportSize({ width: 1280, height: 900 });

    const logFixtureDb = new pg.Client({ connectionString: browserDatabaseUrl() });
    await logFixtureDb.connect();
    let logFixtureRunId: number | undefined;
    let expiringPreviewId: number | undefined;
    try {
      const pullRequestResult = await logFixtureDb.query(
        `SELECT pr.id, pr.repo_id
         FROM pull_requests pr
         JOIN repositories r ON r.id = pr.repo_id
         JOIN organizations o ON o.id = r.org_id
         WHERE o.slug = $1 AND r.name = $2 AND pr.number = 1`,
        [org, repo],
      );
      expect(pullRequestResult.rows).toHaveLength(1);
      const pullRequestId = pullRequestResult.rows[0]!.id as number;
      const repositoryId = pullRequestResult.rows[0]!.repo_id as number;
      const runResult = await logFixtureDb.query(
        `INSERT INTO job_runs (type, repo_id, pr_id, status, payload, started_at)
         VALUES ('pr_review', $1, $2, 'running', '{}'::jsonb, now())
         RETURNING id`,
        [repositoryId, pullRequestId],
      );
      logFixtureRunId = runResult.rows[0]!.id as number;
      await logFixtureDb.query(
        `INSERT INTO job_events (job_run_id, level, message)
         SELECT $1, 'info', 'Paging fixture ' || lpad(event_number::text, 3, '0')
         FROM generate_series(1, 405) AS event_number`,
        [logFixtureRunId],
      );

      await page.waitForFunction(() => (
        (window as Window & { __forgeLogEventSources?: unknown[] }).__forgeLogEventSources?.length === 1
      ));
      const logStatus = buildLogs.locator(".live-logs-status");
      await expect(logStatus).toContainText("Connecting");
      await page.evaluate(() => {
        const sources = (window as Window & { __forgeLogEventSources?: Array<{ open: () => void }> }).__forgeLogEventSources;
        sources?.[0]?.open();
      });
      await expect(logStatus).toContainText("Live");

      const liveLogResult = await logFixtureDb.query(
        `INSERT INTO job_events (job_run_id, level, message)
         VALUES ($1, 'info', 'Live reconnect fixture') RETURNING id`,
        [logFixtureRunId],
      );
      const liveLogId = liveLogResult.rows[0]!.id as number;
      await page.evaluate((id) => {
        const sources = (window as Window & { __forgeLogEventSources?: Array<{
          emitLog: (data: { id: number; level: "info"; message: string }) => void;
        }> }).__forgeLogEventSources;
        sources?.[0]?.emitLog({ id, level: "info", message: "Live reconnect fixture" });
      }, liveLogId);
      await expect(buildLogs.getByText("Live reconnect fixture", { exact: true })).toHaveCount(1);

      await page.evaluate(() => {
        const sources = (window as Window & { __forgeLogEventSources?: Array<{ fail: () => void }> }).__forgeLogEventSources;
        sources?.[0]?.fail();
      });
      await expect(logStatus).toContainText("Reconnecting");

      const recoveredLogResult = await logFixtureDb.query(
        `INSERT INTO job_events (job_run_id, level, message)
         VALUES ($1, 'warn', 'Recovered reconnect fixture') RETURNING id`,
        [logFixtureRunId],
      );
      const recoveredLogId = recoveredLogResult.rows[0]!.id as number;
      const replayPath = `/api/${org}/${repo}/pulls/1/logs`;
      const replayResponsePromise = page.waitForResponse((response) => new URL(response.url()).pathname === replayPath);
      await page.evaluate(() => {
        const sources = (window as Window & { __forgeLogEventSources?: Array<{ open: () => void }> }).__forgeLogEventSources;
        sources?.[0]?.open();
      });
      const replayResponse = await replayResponsePromise;
      expect(replayResponse.status()).toBe(200);
      const replayBody = await replayResponse.json() as {
        events: Array<{ id: number; level: string; message: string }>;
        hasOlder: boolean;
        before: number | null;
      };
      expect(replayBody.events).toHaveLength(200);
      expect(replayBody.hasOlder).toBe(true);
      expect(replayBody.before).toBeGreaterThan(0);
      expect(replayBody.events.some((event) => event.message === "Paging fixture 001")).toBe(false);
      expect(replayBody.events).toContainEqual({
        id: recoveredLogId,
        level: "warn",
        message: "Recovered reconnect fixture",
      });
      const invalidCursor = await page.context().request.get(`${baseURL}${replayPath}?before=not-a-number`);
      expect(invalidCursor.status()).toBe(400);
      await expect(buildLogs.getByText("Recovered reconnect fixture", { exact: true })).toHaveCount(1);
      await expect(logStatus).toContainText("Live");
      const olderLogsResponsePromise = page.waitForResponse((response) => {
        const url = new URL(response.url());
        return url.pathname === replayPath && url.searchParams.has("before");
      });
      await buildLogs.getByRole("button", { name: "Load older logs" }).click();
      const olderLogsResponse = await olderLogsResponsePromise;
      expect(olderLogsResponse.status()).toBe(200);
      const olderLogs = await olderLogsResponse.json() as {
        events: Array<{ id: number; level: string; message: string }>;
        hasOlder: boolean;
        before: number | null;
      };
      expect(olderLogs.events.some((event) => event.message === "Paging fixture 205")).toBe(true);
      expect(olderLogs.before).toBeGreaterThan(0);
      await expect(buildLogs.getByText("Paging fixture 205", { exact: true })).toBeVisible();
      await expect(buildLogs.getByText("Live reconnect fixture", { exact: true })).toBeVisible();
      await page.evaluate((id) => {
        const sources = (window as Window & { __forgeLogEventSources?: Array<{
          emitLog: (data: { id: number; level: "warn"; message: string }) => void;
        }> }).__forgeLogEventSources;
        sources?.[0]?.emitLog({ id, level: "warn", message: "Recovered reconnect fixture" });
      }, recoveredLogId);
      await expect(buildLogs.getByText("Recovered reconnect fixture", { exact: true })).toHaveCount(1);
      await expect(buildLogs.getByText("Live reconnect fixture", { exact: true })).toHaveCount(1);

      const lateOlderMessage = "Late page-one history must not appear in PR two.";
      let releaseLateOlderResponse: () => void = () => {};
      let resolveOlderRequestStarted: () => void = () => {};
      const lateOlderResponseReleased = new Promise<void>((resolve) => { releaseLateOlderResponse = resolve; });
      const olderRequestStarted = new Promise<void>((resolve) => { resolveOlderRequestStarted = resolve; });
      await page.route(`**${replayPath}?before=*`, async (route) => {
        resolveOlderRequestStarted();
        await lateOlderResponseReleased;
        try {
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              events: [{ id: 1, level: "error", message: lateOlderMessage }],
              hasOlder: false,
              before: null,
            }),
          });
        } catch { /* the PR change should abort this request before the late response */ }
      });
      const olderRequestFailed = page.waitForEvent("requestfailed", (request) => {
        const requestUrl = new URL(request.url());
        return requestUrl.pathname === replayPath && requestUrl.searchParams.has("before");
      });
      await buildLogs.getByRole("button", { name: "Load older logs" }).click();
      await olderRequestStarted;
      await expect(buildLogs.getByRole("button", { name: "Loading older logs…" })).toBeDisabled();

      await exec("git", ["-C", workDir, "checkout", "main"]);
      await exec("git", ["-C", workDir, "checkout", "-b", "feature-pagination-second"]);
      await writeFile(path.join(workDir, "second-pr-log-fixture.txt"), "A second PR owns a separate log stream.\n");
      await exec("git", ["-C", workDir, "add", "second-pr-log-fixture.txt"]);
      await exec("git", ["-C", workDir, "-c", "user.name=Browser Owner", "-c", "user.email=browser-owner@example.test", "commit", "-m", "Add second PR log fixture"]);
      await exec("git", ["-C", workDir, "push", authenticatedGitUrl(), "HEAD:feature-pagination-second"], { env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
      await exec("git", ["-C", workDir, "checkout", "feature-browser"]);
      const secondPrResponse = await page.context().request.post(`${baseURL}/api/${org}/${repo}/pulls/new`, {
        data: { head: "feature-pagination-second", base: "main", title: "Second log fixture PR" },
      });
      expect(secondPrResponse.ok(), `second pull request setup returned HTTP ${secondPrResponse.status()}`).toBe(true);
      expect(await secondPrResponse.json()).toMatchObject({ number: 2 });
      const secondPrResult = await logFixtureDb.query(
        "SELECT id FROM pull_requests WHERE repo_id = $1 AND number = 2",
        [repositoryId],
      );
      expect(secondPrResult.rows).toHaveLength(1);
      await logFixtureDb.query("UPDATE pull_requests SET status = 'closed' WHERE repo_id = $1 AND number = 2", [repositoryId]);
      const secondRunResult = await logFixtureDb.query(
        `INSERT INTO job_runs (type, repo_id, pr_id, status, payload, started_at)
         VALUES ('pr_review', $1, $2, 'running', '{}'::jsonb, now())
         RETURNING id`,
        [repositoryId, secondPrResult.rows[0]!.id],
      );
      await logFixtureDb.query(
        "INSERT INTO job_events (job_run_id, level, message) VALUES ($1, 'info', 'Current PR two log')",
        [secondRunResult.rows[0]!.id],
      );

      const repositoryNavigation = page.getByRole("navigation", { name: "Repository navigation" });
      await repositoryNavigation.getByRole("link", { name: /^Pull requests/ }).click();
      await expect(page).toHaveURL(new RegExp(`/${org}/${repo}/pulls$`));
      await page.getByRole("navigation", { name: "Pull request filters" }).getByRole("link", { name: /Closed/ }).click();
      await expect(page).toHaveURL(/state=closed/);
      await page.locator(".pull-list-row").filter({ hasText: "Second log fixture PR" }).click();
      await expect(page).toHaveURL(new RegExp(`/${org}/${repo}/pulls/2$`));
      const secondBuildLogs = page.locator("details.live-logs");
      if (!(await secondBuildLogs.evaluate((element) => (element as HTMLDetailsElement).open))) {
        await secondBuildLogs.locator("summary").click();
      }
      await expect(secondBuildLogs.getByText("Current PR two log", { exact: true })).toBeVisible();
      await olderRequestFailed;
      releaseLateOlderResponse();
      await expect(page.getByText(lateOlderMessage, { exact: true })).toHaveCount(0);
      await page.unroute(`**${replayPath}?before=*`);

      await page.getByRole("navigation", { name: "Repository navigation" })
        .getByRole("link", { name: "Pull requests 1 open", exact: true }).click();
      await expect(page).toHaveURL(new RegExp(`/${org}/${repo}/pulls$`));
      await page.locator(".pull-list-row").filter({ hasText: "Browser pull request" }).click();
      await expect(page).toHaveURL(new RegExp(`/${org}/${repo}/pulls/1$`));

      const expiringPreview = await logFixtureDb.query(
        `INSERT INTO previews (repo_id, pr_id, branch, commit_sha, status, adapter, url, expires_at)
         SELECT $1, $2, head_branch, head_sha, 'running', 'docker', $3, $4
         FROM pull_requests WHERE id = $2
         RETURNING id`,
        [repositoryId, pullRequestId, "http://preview-expiry.invalid/?access=temporary-test-token", new Date(Date.now() + 5_000)],
      );
      expiringPreviewId = expiringPreview.rows[0]!.id as number;
      await page.goto(`/${org}/${repo}/pulls/1`);
      const livePreviewLink = page.getByRole("link", { name: "Open live preview" });
      await expect(livePreviewLink).toHaveAttribute("href", "http://preview-expiry.invalid/?access=temporary-test-token");
      await expect(page.locator(".pr-check-heading").last()).toContainText("running (docker)");
      await expect(page.getByText("This live preview has expired.")).toBeVisible({ timeout: 10_000 });
      await expect(page.getByRole("link", { name: "Open live preview" })).toHaveCount(0);
      await expect(page.locator(".pr-check-heading").last()).toContainText("exited (docker)");
      await expect(page.locator(".pr-check-heading").last().locator("[aria-live='polite']")).toContainText("exited (docker)");
    } finally {
      try {
        if (expiringPreviewId !== undefined) {
          await logFixtureDb.query("DELETE FROM previews WHERE id = $1", [expiringPreviewId]);
        }
        if (logFixtureRunId !== undefined) {
          await logFixtureDb.query("DELETE FROM job_runs WHERE id = $1", [logFixtureRunId]);
        }
      } finally {
        await logFixtureDb.end();
      }
    }

    let failStatus = true;
    const statusEndpoint = `**/api/${org}/${repo}/pulls/1/status`;
    await page.route(statusEndpoint, async (route) => {
      if (route.request().method() === "POST" && failStatus) {
        failStatus = false;
        await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "status service temporarily unavailable" }) });
      } else {
        await route.continue();
      }
    });
    await page.getByRole("button", { name: "Close", exact: true }).click();
    await expect(prActionAlert).toHaveText("status service temporarily unavailable");
    await expect(page.locator(".pr-status-badge")).toContainText("open");
    await page.getByRole("button", { name: "Close", exact: true }).click();
    await expect(page.locator(".pr-status-badge")).toContainText("closed");
    await expect(page.getByRole("button", { name: "Reopen", exact: true })).toBeVisible();
    const repoNavigation = page.getByRole("navigation", { name: "Repository navigation" });
    await expect(repoNavigation.getByRole("link", { name: "Pull requests", exact: true })).toBeVisible();
    await expect(page.locator(".repo-tab-count-announcement")).toHaveText("Open pull request count is now 0.");
    await page.unroute(statusEndpoint);
    await page.getByRole("button", { name: "Reopen", exact: true }).click();
    await expect(page.locator(".pr-status-badge")).toContainText("open");
    await expect(page.getByRole("button", { name: "Merge pull request" })).toBeVisible();
    await expect(repoNavigation.getByRole("link", { name: "Pull requests 1 open", exact: true })).toBeVisible();

    let failMerge = true;
    const mergeEndpoint = `**/${org}/${repo}/pulls/1/merge`;
    await page.route(mergeEndpoint, async (route) => {
      if (route.request().method() === "POST" && failMerge) {
        failMerge = false;
        await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "merge service temporarily unavailable" }) });
      } else {
        await route.continue();
      }
    });
    await page.getByRole("button", { name: "Merge pull request" }).click();
    await expect(prActionAlert).toHaveText("merge service temporarily unavailable");
    await expect(page.getByRole("button", { name: "Merge pull request" })).toBeVisible();
    const successfulMergeResponse = page.waitForResponse((response) =>
      response.request().method() === "POST" && response.url().endsWith(`/${org}/${repo}/pulls/1/merge`),
    );
    await page.getByRole("button", { name: "Merge pull request" }).click();
    const mergeResponse = await successfulMergeResponse;
    const mergeResult = await mergeResponse.json() as { merged?: string; status?: string };
    expect(mergeResponse.ok(), `merge endpoint returned ${mergeResponse.status()}: ${JSON.stringify(mergeResult)}`).toBe(true);
    expect(mergeResult.status).toBe("merged");
    await expect(page.getByText("This PR is merged.", { exact: true })).toBeVisible({ timeout: 30_000 });
    await expect(page.locator(".pr-status-badge")).toContainText("merged");
    await expect(page.locator(".repo-tab-count-announcement")).toHaveText("Open pull request count is now 0.");
    await page.unroute(mergeEndpoint);

    await page.goto(`/${org}/${repo}/branches`);
    const featureBranch = page.locator(".branch-list-row").filter({ hasText: "feature-browser" });
    await expect(featureBranch).toBeVisible();
    const renderedTip = (await featureBranch.locator(".branch-list-sha").getAttribute("href"))?.split("/").at(-1);
    expect(renderedTip).toMatch(/^(?:[a-f\d]{40}|[a-f\d]{64})$/i);

    // Move the real Git ref after the page rendered so the first confirmation
    // exercises the API's compare-and-swap conflict, then retry with its tip.
    await writeFile(path.join(workDir, "after-review.txt"), "Advance the feature branch after the page loaded.\n");
    await exec("git", ["-C", workDir, "add", "after-review.txt"]);
    await exec("git", ["-C", workDir, "-c", "user.name=Browser Owner", "-c", "user.email=browser-owner@example.test", "commit", "-m", "Advance branch after review"]);
    await exec("git", ["-C", workDir, "push", authenticatedGitUrl(), "HEAD:feature-browser"], { env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
    const movedTip = (await exec("git", ["-C", workDir, "rev-parse", "HEAD"])).stdout.trim();
    expect(movedTip).not.toBe(renderedTip);

    const deleteRequests: Array<Record<string, unknown>> = [];
    page.on("request", (request) => {
      if (request.method() === "POST" && request.url().endsWith(`/api/${org}/${repo}/branches`)) {
        deleteRequests.push(request.postDataJSON() as Record<string, unknown>);
      }
    });
    await featureBranch.getByRole("button", { name: "Delete" }).click();
    const staleResponse = page.waitForResponse((response) =>
      response.request().method() === "POST" && response.url().endsWith(`/api/${org}/${repo}/branches`),
    );
    await featureBranch.getByRole("button", { name: "Confirm delete" }).click();
    const conflict = await staleResponse;
    expect(conflict.status()).toBe(409);
    expect(await conflict.json()).toMatchObject({ currentSha: movedTip });
    await expect(featureBranch.getByRole("alert")).toContainText(`Latest tip: ${movedTip.slice(0, 7)}`);
    expect(deleteRequests[0]).toEqual({ action: "delete", branch: "feature-browser", expectedSha: renderedTip });

    await featureBranch.getByRole("button", { name: "Delete" }).click();
    const deleteResponse = page.waitForResponse((response) =>
      response.request().method() === "POST" && response.url().endsWith(`/api/${org}/${repo}/branches`),
    );
    await featureBranch.getByRole("button", { name: "Confirm delete" }).click();
    const deleted = await deleteResponse;
    expect(deleted.ok()).toBe(true);
    expect(deleteRequests[1]).toEqual({ action: "delete", branch: "feature-browser", expectedSha: movedTip });
    await expect(page.locator(".branch-list-row").filter({ hasText: "feature-browser" })).toHaveCount(0);

    // Recreate the branch and expire the session on the confirmed mutation.
    // After signing in, the browser must make the owner review and confirm the
    // destructive action again instead of replaying it automatically.
    await exec("git", ["-C", workDir, "push", authenticatedGitUrl(), "HEAD:feature-browser"], { env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
    const recreatedBranchDb = new pg.Client({ connectionString: browserDatabaseUrl() });
    await recreatedBranchDb.connect();
    try {
      await expect.poll(async () => {
        const branchResult = await recreatedBranchDb.query<{ commitSha: string }>(
          `SELECT b.commit_sha AS "commitSha"
           FROM branches b
           JOIN repositories r ON r.id = b.repo_id
           JOIN organizations o ON o.id = r.org_id
           WHERE o.slug = $1 AND r.name = $2 AND b.name = 'feature-browser'`,
          [org, repo],
        );
        return branchResult.rows[0]?.commitSha;
      }, { timeout: 30_000 }).toBe(movedTip);
    } finally {
      await recreatedBranchDb.end();
    }
    const branchesPath = `/${org}/${repo}/branches`;
    const expiredBranchRow = page.locator('.branch-list-row[data-branch-name="feature-browser"]');
    await page.goto(branchesPath);
    await expect(expiredBranchRow).toBeVisible();
    const expiredBranchEndpoint = `**/api/${org}/${repo}/branches`;
    let expiredDeleteAttempts = 0;
    const rejectExpiredBranchDelete = async (route: Route) => {
      if (route.request().method() === "POST") {
        expiredDeleteAttempts++;
        await route.fulfill({ status: 401, contentType: "application/json", body: JSON.stringify({ error: "session expired" }) });
      } else {
        await route.continue();
      }
    };
    await page.route(expiredBranchEndpoint, rejectExpiredBranchDelete);
    await expiredBranchRow.getByRole("button", { name: "Delete", exact: true }).click();
    const expiredDeleteResponsePromise = page.waitForResponse((response) =>
      response.request().method() === "POST" && response.url().endsWith(`/api/${org}/${repo}/branches`),
    );
    await expiredBranchRow.getByRole("button", { name: "Confirm delete" }).click();
    expect((await expiredDeleteResponsePromise).status()).toBe(401);
    const expiredDeleteAlert = expiredBranchRow.getByRole("alert");
    await expect(expiredDeleteAlert).toContainText("Your session ended. This branch was not deleted.");
    const branchSignInLink = expiredDeleteAlert.getByRole("link", { name: "Sign in to continue" });
    await expect(branchSignInLink).toHaveAttribute("href", `/login?next=${encodeURIComponent(branchesPath)}`);
    await expect(expiredBranchRow).toBeVisible();
    await expect(expiredBranchRow.getByRole("button", { name: "Confirm delete" })).toHaveCount(0);
    await expect(expiredBranchRow.getByRole("button", { name: "Delete", exact: true })).toBeDisabled();
    expect(expiredDeleteAttempts).toBe(1);

    await page.context().clearCookies();
    await branchSignInLink.click();
    await expect(page).toHaveURL(new RegExp(`/login\\?next=${encodeURIComponent(branchesPath)}`));
    await page.getByLabel("Email").fill(owner.email);
    await page.getByLabel("Password", { exact: true }).fill(owner.password);
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page).toHaveURL(new RegExp(`${branchesPath}$`));
    const reauthenticatedBranchRow = page.locator('.branch-list-row[data-branch-name="feature-browser"]');
    await expect(reauthenticatedBranchRow).toBeVisible();
    await expect(reauthenticatedBranchRow.getByRole("button", { name: "Delete", exact: true })).toBeVisible();
    await expect(reauthenticatedBranchRow.getByRole("button", { name: "Confirm delete" })).toHaveCount(0);
    await page.unroute(expiredBranchEndpoint, rejectExpiredBranchDelete);

    await reauthenticatedBranchRow.getByRole("button", { name: "Delete", exact: true }).click();
    const reauthenticatedDeleteResponsePromise = page.waitForResponse((response) =>
      response.request().method() === "POST" && response.url().endsWith(`/api/${org}/${repo}/branches`),
    );
    await reauthenticatedBranchRow.getByRole("button", { name: "Confirm delete" }).click();
    expect((await reauthenticatedDeleteResponsePromise).ok()).toBe(true);
    expect(expiredDeleteAttempts).toBe(1);
    expect(deleteRequests[2]).toMatchObject({ action: "delete", branch: "feature-browser", expectedSha: movedTip });
    expect(deleteRequests[3]).toEqual(deleteRequests[2]);
    await expect(reauthenticatedBranchRow).toHaveCount(0);

    await page.goto(`/${org}/${repo}/releases/new`);
    const releaseEndpoint = `**/api/${org}/${repo}/releases`;
    let releaseCreateAttempts = 0;
    let releaseRetryBody: Record<string, unknown> | undefined;
    await page.route(releaseEndpoint, async (route) => {
      if (route.request().method() === "POST") {
        if (releaseCreateAttempts++ === 0) {
          await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "Temporary release failure." }) });
        } else {
          releaseRetryBody = route.request().postDataJSON() as Record<string, unknown>;
          await route.continue();
        }
      } else {
        await route.continue();
      }
    });
    await page.getByLabel("Tag").fill("v0.1.0");
    await page.getByLabel("Target (branch or sha, default: main)").fill("main");
    await page.getByLabel("Release title").fill("Browser release");
    await page.getByLabel("Notes (Markdown)").fill("Initial release notes.");
    await page.getByRole("checkbox", { name: "pre-release" }).check();
    await page.getByRole("button", { name: "Publish release" }).click();
    await expect(page.locator(".new-release-error")).toHaveText("Temporary release failure.");
    await expect(page.getByLabel("Tag")).toHaveValue("v0.1.0");
    await expect(page.getByLabel("Target (branch or sha, default: main)")).toHaveValue("main");
    await expect(page.getByLabel("Release title")).toHaveValue("Browser release");
    await expect(page.getByLabel("Notes (Markdown)")).toHaveValue("Initial release notes.");
    await expect(page.getByRole("checkbox", { name: "pre-release" })).toBeChecked();
    await page.getByLabel("Notes (Markdown)").fill("Corrected release notes after retry.");
    await expect(page.locator(".new-release-error")).toHaveCount(0);
    await page.getByRole("button", { name: "Publish release" }).click();
    await expect(page).toHaveURL(new RegExp(`/${org}/${repo}/releases$`));
    expect(releaseCreateAttempts).toBe(2);
    expect(releaseRetryBody).toMatchObject({
      tagName: "v0.1.0",
      targetRef: "main",
      name: "Browser release",
      notes: "Corrected release notes after retry.",
      prerelease: true,
    });
    await page.unroute(releaseEndpoint);
    await expect(page.getByText("Browser release", { exact: true })).toBeVisible();
    await expect(page.getByText("v0.1.0", { exact: true })).toBeVisible();
    await expect(page.getByText("Corrected release notes after retry.", { exact: true })).toBeVisible();
    await expect(page.getByText("pre-release", { exact: true })).toBeVisible();

    await page.goto(`/${org}/${repo}/releases/new`);
    await page.getByLabel("Tag").fill("v0.1.0");
    await page.getByLabel("Target (branch or sha, default: main)").fill("main");
    await page.getByLabel("Release title").fill("Browser release");
    await page.getByLabel("Notes (Markdown)").fill("Corrected release notes after retry.");
    await page.getByRole("checkbox", { name: "pre-release" }).check();
    let firstResponseDropped = false;
    await page.route(releaseEndpoint, async (route) => {
      if (route.request().method() === "POST" && !firstResponseDropped) {
        firstResponseDropped = true;
        const committed = await route.fetch();
        expect(committed.ok()).toBe(true);
        await route.abort("connectionreset");
      } else {
        await route.continue();
      }
    });
    await page.getByRole("button", { name: "Publish release" }).click();
    await expect(page.locator(".new-release-error")).toContainText("Check your connection and try again.");
    await expect(page.getByLabel("Tag")).toHaveValue("v0.1.0");
    const replayResponse = page.waitForResponse((response) =>
      response.request().method() === "POST" && response.url().endsWith(`/api/${org}/${repo}/releases`),
    );
    await page.getByRole("button", { name: "Publish release" }).click();
    const replay = await replayResponse;
    expect(replay.status()).toBe(200);
    expect(await replay.json()).toMatchObject({ ok: true, tagName: "v0.1.0", alreadyPublished: true });
    await page.unroute(releaseEndpoint);
    await expect(page).toHaveURL(new RegExp(`/${org}/${repo}/releases$`));
    await expect(page.getByText("v0.1.0", { exact: true })).toHaveCount(1);
    await expect(page.getByText("Browser release", { exact: true })).toHaveCount(1);

    await page.goto(`/${org}`);
    const reviewerRole = page.getByLabel(`Role for @${reviewer.handle}`);
    let failRoleChange = true;
    await page.route(membersEndpoint, async (route) => {
      if (route.request().method() === "PATCH" && failRoleChange) {
        failRoleChange = false;
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({ error: "member role service temporarily unavailable" }),
        });
      } else {
        await route.continue();
      }
    });
    await reviewerRole.selectOption("read");
    await expect(membersPanel.getByRole("alert")).toHaveText("member role service temporarily unavailable");
    await expect(reviewerRole).toHaveValue("write");
    await page.unroute(membersEndpoint);
    await reviewerRole.selectOption("admin");
    await expect(membersPanel.locator(".divide-y > div").filter({ hasText: `@${reviewer.handle}` })).toContainText("admin");
    await reviewerRole.selectOption("read");
    await expect(reviewerRole).toHaveValue("read");

    await reviewerPage.goto(`/${org}/${repo}/releases/new`);
    await reviewerPage.getByLabel("Tag").fill("v0.2.0");
    await reviewerPage.getByLabel("Target (branch or sha, default: main)").fill("main");
    await reviewerPage.getByLabel("Release title").fill("Read-only release attempt");
    await reviewerPage.getByLabel("Notes (Markdown)").fill("These notes must remain after permission is denied.");
    await reviewerPage.getByRole("checkbox", { name: "pre-release" }).check();
    const deniedRelease = reviewerPage.waitForResponse((response) =>
      response.request().method() === "POST" && response.url().endsWith(`/api/${org}/${repo}/releases`),
    );
    await reviewerPage.getByRole("button", { name: "Publish release" }).click();
    const denied = await deniedRelease;
    expect(denied.status()).toBe(403);
    expect(await denied.json()).toEqual({ error: "no write access to this org" });
    await expect(reviewerPage).toHaveURL(new RegExp(`/${org}/${repo}/releases/new$`));
    await expect(reviewerPage.locator(".new-release-error")).toHaveText("no write access to this org");
    await expect(reviewerPage.getByLabel("Tag")).toHaveValue("v0.2.0");
    await expect(reviewerPage.getByLabel("Target (branch or sha, default: main)")).toHaveValue("main");
    await expect(reviewerPage.getByLabel("Release title")).toHaveValue("Read-only release attempt");
    await expect(reviewerPage.getByLabel("Notes (Markdown)")).toHaveValue("These notes must remain after permission is denied.");
    await expect(reviewerPage.getByRole("checkbox", { name: "pre-release" })).toBeChecked();

    await page.goto(`/${org}`);
    const reviewerRow = membersPanel.locator(".divide-y > div").filter({ hasText: `@${reviewer.handle}` });
    const removeReviewer = reviewerRow.getByRole("button", { name: "Remove" });
    let cancelledMessage = "";
    page.once("dialog", (dialog) => {
      cancelledMessage = dialog.message();
      void dialog.dismiss();
    });
    await removeReviewer.click();
    expect(cancelledMessage).toBe(`Remove @${reviewer.handle} from ${org}? This revokes their access to this organization.`);
    await expect(reviewerRow).toBeVisible();

    let failRemoval = true;
    await page.route(membersEndpoint, async (route) => {
      if (route.request().method() === "DELETE" && failRemoval) {
        failRemoval = false;
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({ error: "member removal service temporarily unavailable" }),
        });
      } else {
        await route.continue();
      }
    });
    let failedRemovalMessage = "";
    page.once("dialog", (dialog) => {
      failedRemovalMessage = dialog.message();
      void dialog.accept();
    });
    await removeReviewer.click();
    expect(failedRemovalMessage).toBe(`Remove @${reviewer.handle} from ${org}? This revokes their access to this organization.`);
    await expect(membersPanel.getByRole("alert")).toHaveText("member removal service temporarily unavailable");
    await expect(reviewerRow).toBeVisible();
    await page.unroute(membersEndpoint);

    page.once("dialog", (dialog) => { void dialog.accept(); });
    await removeReviewer.click();
    await expect(reviewerRow).toHaveCount(0);
    await expect(ownerRow).toContainText("admin · owner");
  });

  test("supports keyboard navigation and selection in compare branch comboboxes", async ({ page }) => {
    await signIn(page, owner);
    await page.route(`**/api/${org}/${repo}/branches*`, async (route) => route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ branches: ["alpha", "main", "zeta"] }),
    }));
    await page.goto(`/${org}/${repo}/compare`);

    const base = page.getByRole("combobox", { name: "base branch" });
    const listbox = page.getByRole("listbox", { name: "base branches" });
    const options = listbox.getByRole("option");
    await base.focus();
    await expect(options).toHaveCount(3);
    await base.press("ArrowDown");
    await expect(base).toHaveAttribute("aria-activedescendant", "compare-base-options-option-0");
    await base.press("ArrowDown");
    await expect(base).toHaveAttribute("aria-activedescendant", "compare-base-options-option-1");
    await base.press("ArrowUp");
    await expect(base).toHaveAttribute("aria-activedescendant", "compare-base-options-option-0");
    await base.press("End");
    await expect(base).toHaveAttribute("aria-activedescendant", "compare-base-options-option-2");
    await base.press("Enter");
    await expect(base).toHaveValue("zeta");
    await expect(listbox).toHaveCount(0);

    await base.fill("");
    await base.press("ArrowDown");
    await expect(options).toHaveCount(3);
    await base.press("End");
    await base.press("Escape");
    await expect(base).toHaveAttribute("aria-expanded", "false");
    await expect(base).toHaveValue("");

    await base.press("ArrowDown");
    await expect(options).toHaveCount(3);
    await base.press("Home");
    await expect(base).toHaveAttribute("aria-activedescendant", "compare-base-options-option-0");
    await base.press("Enter");
    await expect(base).toHaveValue("alpha");
  });

  test("uses the command palette by keyboard and stays within a narrow viewport", async ({ page }) => {
    await signIn(page, owner);
    await page.goto("/");
    const accountMenu = page.getByRole("button", { name: `Account menu for ${owner.name}` });
    await accountMenu.click();
    await expect(accountMenu).toHaveAttribute("aria-expanded", "true");
    await expect(page.getByRole("navigation", { name: "Account menu" }).getByRole("link", { name: "Your profile" }))
      .toHaveAttribute("href", `/u/${owner.handle}`);
    await expect(page.getByRole("navigation", { name: "Account menu" }).getByRole("link", { name: "Account settings" }))
      .toHaveAttribute("href", "/settings");
    await page.keyboard.press("Escape");
    await expect(accountMenu).toHaveAttribute("aria-expanded", "false");
    await expect(accountMenu).toBeFocused();

    await accountMenu.click();
    await page.keyboard.press("Tab");
    await expect(page.getByRole("navigation", { name: "Account menu" }).getByRole("link", { name: "Your profile" })).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(page.getByRole("navigation", { name: "Account menu" }).getByRole("link", { name: "Account settings" })).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(page.getByRole("button", { name: "Sign out", exact: true })).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(accountMenu).toHaveAttribute("aria-expanded", "false");

    await page.route("**/api/auth/logout", async (route) => route.fulfill({ status: 503, body: "" }));
    await accountMenu.click();
    await page.getByRole("button", { name: "Sign out", exact: true }).click();
    await expect(page.locator(".account-menu-error")).toHaveText("Could not sign out. Check your connection and try again.");
    await expect(accountMenu).toHaveAttribute("aria-expanded", "true");
    await page.unroute("**/api/auth/logout");
    await page.keyboard.press("Escape");

    await page.setViewportSize({ width: 320, height: 812 });
    await expect(page.getByRole("heading", { name: "Repositories", level: 1 })).toBeVisible();
    const firstRepository = page.locator(".workspace-repository").first();
    await expect(firstRepository).toBeVisible();
    const firstRepositoryTop = await firstRepository.evaluate((element) => element.getBoundingClientRect().top);
    expect(firstRepositoryTop, "first repository should be easy to reach on mobile").toBeLessThan(500);
    const mobileSearch = page.getByRole("button", { name: "Open command palette" });
    await expect(mobileSearch).toBeVisible();
    const mobileSearchWidth = await page.evaluate(() => ({ viewport: document.documentElement.clientWidth, document: document.documentElement.scrollWidth }));
    expect(mobileSearchWidth.document, `dashboard overflow at ${mobileSearchWidth.viewport}px`).toBeLessThanOrEqual(mobileSearchWidth.viewport + 1);
    await page.keyboard.press("Control+k");
    const mobilePalette = page.getByPlaceholder(/Jump to/);
    await expect(mobilePalette).toBeFocused();
    const paletteDialog = page.getByRole("dialog", { name: "Command palette" });
    await expect(paletteDialog).toBeVisible();
    const dialogBounds = await paletteDialog.evaluate((element) => {
      const rect = element.getBoundingClientRect();
      return { left: rect.left, right: rect.right, clientWidth: element.clientWidth, scrollWidth: element.scrollWidth };
    });
    expect(dialogBounds.left).toBeGreaterThanOrEqual(0);
    expect(dialogBounds.right).toBeLessThanOrEqual(320);
    expect(dialogBounds.scrollWidth, "command palette should not scroll horizontally on mobile").toBeLessThanOrEqual(dialogBounds.clientWidth + 1);
    await expect(page.getByRole("listbox", { name: "Command results" })).toBeVisible();
    await expect(mobilePalette).toHaveAttribute("placeholder", /issues/);
    const commandResults = page.getByRole("listbox", { name: "Command results" });
    const commandOptions = commandResults.getByRole("option");
    await expect(commandOptions.filter({ hasText: `${org}/${repo}` })).toBeVisible();
    const lastCommandOption = `command-option-${(await commandOptions.count()) - 1}`;
    await expect(mobilePalette).toHaveAttribute("aria-activedescendant", "command-option-0");
    await mobilePalette.press("ArrowUp");
    await expect(mobilePalette).toHaveAttribute("aria-activedescendant", lastCommandOption);
    await mobilePalette.press("Home");
    await expect(mobilePalette).toHaveAttribute("aria-activedescendant", "command-option-0");
    await mobilePalette.press("ArrowDown");
    await expect(mobilePalette).toHaveAttribute("aria-activedescendant", "command-option-1");
    await mobilePalette.press("End");
    await expect(mobilePalette).toHaveAttribute("aria-activedescendant", lastCommandOption);
    await mobilePalette.press("ArrowDown");
    await expect(mobilePalette).toHaveAttribute("aria-activedescendant", "command-option-0");
    await mobilePalette.fill("qzx-no-command-match");
    await expect(commandResults.getByRole("status")).toHaveText("No matches");
    await mobilePalette.press("ArrowDown");
    await mobilePalette.press("ArrowUp");
    await mobilePalette.press("Home");
    await mobilePalette.press("End");
    await expect(mobilePalette).not.toHaveAttribute("aria-activedescendant");
    await mobilePalette.fill("");
    const shortcutsButton = page.getByRole("button", { name: "Keyboard shortcuts" });
    await page.keyboard.press("Tab");
    await expect(shortcutsButton).toBeFocused();
    await page.keyboard.press("Enter");
    const shortcutHelp = page.getByRole("region", { name: "Keyboard shortcuts" });
    await expect(shortcutHelp).toContainText("Open command palette");
    await expect(shortcutHelp).toContainText("Find a file in a repository");
    await expect(shortcutHelp).toContainText("Submit a review comment");
    await expect(shortcutsButton).toHaveAttribute("aria-expanded", "true");
    const helpWidth = await shortcutHelp.evaluate((element) => ({ client: element.clientWidth, scroll: element.scrollWidth }));
    expect(helpWidth.scroll, "keyboard help should fit without horizontal scrolling on mobile").toBeLessThanOrEqual(helpWidth.client + 1);
    await page.keyboard.press("Tab");
    await expect(page.getByRole("button", { name: "Close", exact: true })).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await expect(shortcutsButton).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(shortcutsButton).toHaveAttribute("aria-expanded", "false");
    await page.keyboard.press("Tab");
    await expect(page.getByRole("button", { name: "Close", exact: true })).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(mobilePalette).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await expect(page.getByRole("button", { name: "Close", exact: true })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(accountMenu).toBeFocused();

    await page.evaluate(() => {
      const editable = document.createElement("div");
      editable.contentEditable = "true";
      editable.dataset.testSlashInput = "true";
      document.body.append(editable);
      editable.focus();
    });
    await page.keyboard.press("/");
    await expect(page.getByRole("dialog", { name: "Command palette" })).toHaveCount(0);
    await page.locator('[data-test-slash-input="true"]').evaluate((element) => element.remove());
    await mobileSearch.focus();
    await page.keyboard.press("/");
    await expect(page.getByRole("dialog", { name: "Command palette" })).toBeVisible();
    await page.getByRole("button", { name: "Close" }).click();
    await expect(mobileSearch).toBeFocused();
    await page.setViewportSize({ width: 375, height: 812 });
    const dashboardWidth = await page.evaluate(() => ({ viewport: document.documentElement.clientWidth, document: document.documentElement.scrollWidth }));
    expect(dashboardWidth.document, `dashboard overflow at ${dashboardWidth.viewport}px`).toBeLessThanOrEqual(dashboardWidth.viewport + 1);

    await page.goto("/search");
    const searchSubmit = page.getByRole("button", { name: "Search", exact: true });
    await expect(page.locator("html")).toHaveClass(/dark/);
    await expect(searchSubmit).toHaveCSS("color", "rgb(9, 9, 11)");
    await expect(searchSubmit).toHaveCSS("background-color", "rgb(250, 250, 250)");
    const searchWidth = await page.evaluate(() => ({ viewport: document.documentElement.clientWidth, document: document.documentElement.scrollWidth }));
    expect(searchWidth.document, `search overflow at ${searchWidth.viewport}px`).toBeLessThanOrEqual(searchWidth.viewport + 1);
    const olderRepoCursor = "cursor-older-repository-window";
    let failOlderRepositoryWindow = true;
    const literalSearchRequests: Array<{ q: string; mode: string; repoCursor?: string }> = [];
    await page.route("**/api/search", async (route) => {
      const body = route.request().postDataJSON() as { q: string; mode: string; repoCursor?: string };
      literalSearchRequests.push(body);
      if (body.repoCursor === olderRepoCursor && failOlderRepositoryWindow) {
        failOlderRepositoryWindow = false;
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({ error: "search service temporarily unavailable" }),
        });
      } else if (body.repoCursor === olderRepoCursor) {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            matches: [{ repo: "older/legacy-repo", branch: "release/1", path: "src/legacy.ts", line: 8, content: "older repository match" }],
            scannedRepos: 20,
            repoWindowSize: 20,
            truncated: false,
            hasMoreRepos: false,
            nextRepoCursor: null,
          }),
        });
      } else {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            matches: [
              { repo: "recent/current-repo", branch: "feature/search", path: "src/current.ts", line: 3, content: "recent repository match" },
              { repo: "recent/another-repo", branch: "main", path: "src/another.ts", line: 5, content: "another recent match" },
            ],
            scannedRepos: 20,
            repoWindowSize: 20,
            truncated: false,
            hasMoreRepos: true,
            nextRepoCursor: olderRepoCursor,
          }),
        });
      }
    });
    await page.getByRole("button", { name: "Literal / regex" }).click();
    await page.getByRole("textbox", { name: "Search code" }).fill("window needle");
    await page.getByRole("button", { name: "Search", exact: true }).click();
    const literalScope = page.getByRole("region", { name: "Literal search repository scope" });
    const currentMatch = page.getByRole("link", { name: "src/current.ts:3", exact: true });
    await expect(currentMatch)
      .toHaveAttribute("href", "/recent/current-repo?ref=feature%2Fsearch&path=src%2Fcurrent.ts#L3");
    await expect(page.locator(".card").filter({ has: currentMatch }).getByText("feature/search", { exact: true })).toBeVisible();
    await expect(literalScope).toContainText("Searched 20 repositories so far. Older repositories have not been searched yet.");
    await expect(page.getByRole("link", { name: "src/current.ts:3", exact: true })).toBeVisible();
    await expect(page.getByRole("link", { name: "src/legacy.ts:8", exact: true })).toHaveCount(0);
    await page.getByRole("button", { name: "Search older repositories" }).click();
    await expect(literalScope.getByRole("alert")).toHaveText("search service temporarily unavailable");
    await expect(page.getByRole("link", { name: "src/current.ts:3", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Retry searching older repositories" }).click();
    await expect(page.getByRole("link", { name: "src/legacy.ts:8", exact: true })).toBeVisible();
    await expect(page.getByRole("link", { name: "src/legacy.ts:8", exact: true }))
      .toHaveAttribute("href", "/older/legacy-repo?ref=release%2F1&path=src%2Flegacy.ts#L8");
    await expect(literalScope).toContainText("Searched 40 repositories. No older repository window remains.");
    await expect(literalScope.getByRole("button", { name: "Search older repositories" })).toHaveCount(0);
    await expect(literalScope.locator('[role="status"]')).toHaveText("Searched 20 more repositories.");
    expect(literalSearchRequests.map((request) => request.repoCursor)).toEqual([undefined, olderRepoCursor, olderRepoCursor]);
    await page.unroute("**/api/search");
    await page.keyboard.press("Control+k");
    const palette = page.getByPlaceholder(/Jump to/);
    await expect(palette).toBeFocused();
    await palette.fill("settings");
    await palette.press("Enter");
    await expect(page).toHaveURL(`${baseURL}/settings`);
    await expect(page.getByRole("heading", { name: "Two-factor authentication" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Open command palette" })).toBeFocused();
    const accountWidth = await page.evaluate(() => ({ viewport: document.documentElement.clientWidth, document: document.documentElement.scrollWidth }));
    expect(accountWidth.document, `account settings overflow at ${accountWidth.viewport}px`).toBeLessThanOrEqual(accountWidth.viewport + 1);

    const darkThemeColors = await page.evaluate(() => {
      const mark = document.querySelector(".forge-mark rect");
      const card = document.querySelector(".card");
      return {
        background: getComputedStyle(document.body).backgroundColor,
        foreground: getComputedStyle(document.body).color,
        surface: card ? getComputedStyle(card).backgroundColor : "",
        border: card ? getComputedStyle(card).borderTopColor : "",
        buttonShadow: getComputedStyle(document.querySelector(".btn")!).boxShadow,
        mark: mark ? getComputedStyle(mark).fill : "",
      };
    });
    await page.getByRole("button", { name: "Switch to light theme" }).click();
    await expect(page.locator("html")).toHaveClass(/light/);
    // Theme colors transition briefly after the root class changes. Wait for
    // the surface token to settle before sampling the complete palette below.
    await expect(page.locator(".card").first()).toHaveCSS("background-color", "rgb(250, 250, 250)");
    const lightThemeColors = await page.evaluate(() => {
      const mark = document.querySelector(".forge-mark rect");
      const card = document.querySelector(".card");
      return {
        background: getComputedStyle(document.body).backgroundColor,
        foreground: getComputedStyle(document.body).color,
        surface: card ? getComputedStyle(card).backgroundColor : "",
        border: card ? getComputedStyle(card).borderTopColor : "",
        buttonShadow: getComputedStyle(document.querySelector(".btn")!).boxShadow,
        mark: mark ? getComputedStyle(mark).fill : "",
      };
    });
    expect(darkThemeColors.background).toBe("rgb(9, 9, 11)");
    expect(darkThemeColors.surface).toBe("rgb(17, 17, 19)");
    expect(darkThemeColors.border).toBe("rgb(39, 39, 42)");
    expect(darkThemeColors.buttonShadow).toBe("none");
    expect(lightThemeColors.background).toBe("rgb(255, 255, 255)");
    expect(lightThemeColors.surface).toBe("rgb(250, 250, 250)");
    expect(lightThemeColors.border).toBe("rgb(228, 228, 231)");
    expect(lightThemeColors.buttonShadow).toBe("none");
    expect(lightThemeColors.foreground).not.toBe(darkThemeColors.foreground);
    expect(lightThemeColors.mark).not.toBe(darkThemeColors.mark);
    await page.reload();
    await expect(page.locator("html")).toHaveClass(/light/);
    await expect(page.getByRole("button", { name: "Switch to dark theme" })).toBeVisible();
    await page.getByRole("button", { name: "Switch to dark theme" }).click();
    await expect(page.locator("html")).toHaveClass(/dark/);

    const dimensions = await page.evaluate(() => ({
      viewport: document.documentElement.clientWidth,
      document: document.documentElement.scrollWidth,
      overflowing: Array.from(document.querySelectorAll<HTMLElement>("body *"))
        .map((element) => {
          const rect = element.getBoundingClientRect();
          return { tag: element.tagName, text: element.innerText?.slice(0, 45), left: Math.round(rect.left), right: Math.round(rect.right), width: Math.round(rect.width) };
        })
        .filter((element) => element.right > document.documentElement.clientWidth + 1 || element.left < -1)
        .sort((a, b) => b.right - a.right)
        .slice(0, 8),
    }));
    expect(dimensions.document, `mobile overflow at ${dimensions.viewport}px: ${JSON.stringify(dimensions.overflowing)}`)
      .toBeLessThanOrEqual(dimensions.viewport + 1);

    await page.goto(`/${org}/${repo}`);
    await expect(page.locator(".latest-commit-summary")).toBeVisible();
    const repositoryWidth = await page.evaluate(() => ({
      viewport: document.documentElement.clientWidth,
      document: document.documentElement.scrollWidth,
    }));
    expect(repositoryWidth.document, `repository overview overflow at ${repositoryWidth.viewport}px`)
      .toBeLessThanOrEqual(repositoryWidth.viewport + 1);

    await page.goto(`/${org}/${repo}/pulls`);
    const pullsWidth = await page.evaluate(() => ({ viewport: document.documentElement.clientWidth, document: document.documentElement.scrollWidth }));
    expect(pullsWidth.document, `pull request list overflow at ${pullsWidth.viewport}px`)
      .toBeLessThanOrEqual(pullsWidth.viewport + 1);

    for (const route of ["commits", "branches", "issues", "issues/new", "issues/1", "pulls/new", "new"]) {
      await page.goto(`/${org}/${repo}/${route}`);
      const width = await page.evaluate(() => ({ viewport: document.documentElement.clientWidth, document: document.documentElement.scrollWidth }));
      expect(width.document, `${route} overflow at ${width.viewport}px`).toBeLessThanOrEqual(width.viewport + 1);
    }
  });

  test("restores sign-out controls and offers an accessible retry after a stalled request", async ({ page }) => {
    const account = createBrowserAccount("logout");
    await register(page, account);
    await page.goto("/");
    const accountMenu = page.getByRole("button", { name: `Account menu for ${account.name}` });
    await accountMenu.click();

    let releaseResponse!: () => void;
    const responseGate = new Promise<void>((resolve) => { releaseResponse = resolve; });
    const logoutEndpoint = "**/api/auth/logout";
    await page.route(logoutEndpoint, async (route) => {
      await responseGate;
      await route.fulfill({ status: 503, body: "" }).catch(() => {});
    });

    await page.getByRole("button", { name: "Sign out", exact: true }).click();
    await expect(page.locator(".account-menu-error")).toHaveText("Could not sign out. Check your connection and try again.", { timeout: 15_000 });
    await expect(page.getByRole("button", { name: "Sign out", exact: true })).toBeEnabled();
    await expect(accountMenu).toHaveAttribute("aria-expanded", "true");

    await page.unroute(logoutEndpoint);
    releaseResponse();
  });

  test("aborts account-settings bootstrap requests when leaving the page", async ({ page }) => {
    const account = createBrowserAccount("settings");
    await register(page, account);
    await page.goto("/settings");

    let releaseResponses!: () => void;
    const responseGate = new Promise<void>((resolve) => { releaseResponses = resolve; });
    const started = new Set<string>();
    const failed = new Set<string>();
    const endpoints = ["keys", "pats", "2fa"];
    let resolveAllRequestsStarted!: () => void;
    const allRequestsStarted = new Promise<void>((resolve) => { resolveAllRequestsStarted = resolve; });
    page.on("requestfailed", (request) => {
      const endpoint = endpoints.find((kind) => new URL(request.url()).pathname === `/api/${kind}`);
      if (endpoint) failed.add(endpoint);
    });
    for (const endpoint of endpoints) {
      await page.route(`**/api/${endpoint}`, async (route) => {
        started.add(endpoint);
        if (started.size === endpoints.length) resolveAllRequestsStarted();
        await responseGate;
        try {
          await route.fulfill({ status: 200, contentType: "application/json", body: "{}" });
        } catch { /* The browser should have canceled this intercepted request. */ }
      });
    }
    await page.goto("/settings");
    await allRequestsStarted;
    expect(started.size).toBe(3);

    await page.getByRole("button", { name: `Account menu for ${account.name}` }).click();
    await page.getByRole("navigation", { name: "Account menu" }).getByRole("link", { name: "Your profile" }).click();
    await expect(page).toHaveURL(new RegExp(`/u/${account.handle}$`));
    await expect.poll(() => failed.size).toBe(3);
    releaseResponses();
  });

  test("keeps the last unread badge and retries a failed notification summary refresh", async ({ page }) => {
    await register(page, createBrowserAccount("notifications"));
    let summaryCalls = 0;
    await page.route((url) => {
      const parsed = new URL(url);
      return parsed.pathname === "/api/notifications" && parsed.searchParams.get("summary") === "1";
    }, async (route) => {
      summaryCalls++;
      if (summaryCalls === 2) {
        await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "temporarily unavailable" }) });
      } else {
        await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ unread: summaryCalls === 1 ? 7 : 2 }) });
      }
    });

    await page.goto("/");
    const unreadBadge = page.locator(".notification-count");
    await expect(unreadBadge).toHaveText("7");
    await page.evaluate(() => window.dispatchEvent(new Event("forge:notifications-updated")));
    await expect(page.locator(".notification-refresh-status")).toContainText("Showing the last known count.");
    await expect(unreadBadge).toHaveText("7");

    await page.getByRole("button", { name: "Retry unread notification count refresh" }).click();
    await expect(unreadBadge).toHaveText("2");
    await expect(page.getByRole("button", { name: "Retry unread notification count refresh" })).toHaveCount(0);
  });

  test("announces delayed workspace and search loading during keyboard navigation", async ({ page }) => {
    const expectLoading = async () => {
      const status = page.getByRole("status", { name: "Loading page" });
      await expect(status).toHaveText("Loading page…");
      await expect(status).toHaveAttribute("aria-live", "polite");
      await expect(status).toHaveAttribute("aria-busy", "true");
      return status;
    };
    const navigateWithRepositoryLock = async (
      path: string,
      trigger: () => Promise<void>,
      assertLoaded: () => Promise<void>,
    ) => {
      const blocker = new pg.Client({ connectionString: browserDatabaseUrl() });
      await blocker.connect();
      await blocker.query("BEGIN");
      await blocker.query('LOCK TABLE "repositories" IN ACCESS EXCLUSIVE MODE');
      let released = false;
      const release = async () => {
        if (released) return;
        released = true;
        await blocker.query("ROLLBACK");
      };

      try {
        const navigation = trigger();
        await expect.poll(async () => {
          const result = await blocker.query(
            "SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE pid <> pg_backend_pid() AND wait_event_type = 'Lock' AND query ILIKE $1",
            ["%repositories%"],
          );
          return result.rows[0]?.waiting ?? 0;
        }, { timeout: 10_000 }).toBeGreaterThan(0);
        const status = await expectLoading();
        await release();
        await navigation;
        await expect(page).toHaveURL(baseURL + path);
        await expect(status).toHaveCount(0);
        await assertLoaded();
      } finally {
        await release();
        await blocker.end();
      }
    };
    const runCommand = async (query: string) => {
      await page.keyboard.press("Control+k");
      const palette = page.getByRole("combobox", { name: "Search commands and repositories" });
      await expect(palette).toBeVisible();
      await palette.fill(query);
      await palette.press("Enter");
    };

    let releaseSearch: (() => void) | undefined;
    let searchPaused = false;
    const searchHandler = async (route: Route) => {
      searchPaused = true;
      await new Promise<void>((resolve) => { releaseSearch = resolve; });
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ results: [], mode: "semantic", embeddingModel: "browser-test", scanned: 0 }),
      });
    };

    await signIn(page, owner);
    const repositoryPath = `/${org}/${repo}`;
    await page.goto(repositoryPath);
    await expect(page.locator(".code-layout")).toBeVisible();

    await runCommand("Semantic & literal code search");
    await expect(page).toHaveURL(baseURL + "/search");
    await expect(page.getByRole("heading", { name: "Search code" })).toBeVisible();

    const inProgress = page.getByRole("status", { name: "Search in progress" });
    await page.route("**/api/search", searchHandler);
    try {
      await page.getByRole("textbox", { name: "Search code" }).fill("search loading fixture");
      await page.getByRole("button", { name: "Search", exact: true }).click();
      await expect.poll(() => searchPaused, { timeout: 10_000 }).toBe(true);
      await expect(inProgress).toHaveText("Searching code…");
      await expect(inProgress).toHaveAttribute("aria-live", "polite");
      await expect(inProgress).toHaveAttribute("aria-busy", "true");

      releaseSearch?.();
      await expect(inProgress).toHaveAttribute("aria-busy", "false");
      await expect(page.locator(".search-retrieval")).toHaveText("Semantic · browser-test · 0 candidates");
    } finally {
      releaseSearch?.();
      await page.unroute("**/api/search", searchHandler);
    }

    // A document request makes the delayed dashboard boundary independent of cached App Router segments.
    await page.goto(repositoryPath);
    await expect(page.locator(".code-layout")).toBeVisible();
    await navigateWithRepositoryLock("/", async () => {
      await page.goto("/", { waitUntil: "commit" });
    }, async () => await expect(page.getByRole("heading", { name: "Repositories", exact: true })).toBeVisible());

    const profilePath = "/u/" + owner.handle;
    const accountMenu = page.getByRole("button", { name: "Account menu for " + owner.name });
    await accountMenu.focus();
    await accountMenu.press("Enter");
    const profileLink = page.getByRole("navigation", { name: "Account menu" }).getByRole("link", { name: "Your profile" });
    await profileLink.press("Enter");
    await expect(page).toHaveURL(baseURL + profilePath);
    await expect(page.getByRole("heading", { name: owner.name })).toBeVisible();

    // Cold document navigation verifies the profile Suspense fallback without depending on router cache state.
    await page.goto(repositoryPath);
    await expect(page.locator(".code-layout")).toBeVisible();
    await navigateWithRepositoryLock(profilePath, async () => {
      await page.goto(profilePath, { waitUntil: "commit" });
    }, async () => await expect(page.getByRole("heading", { name: owner.name })).toBeVisible());

    // Keep keyboard organization navigation separate from the cold-load assertion.
    await page.goto(repositoryPath);
    await expect(page.locator(".code-layout")).toBeVisible();
    const organizationPath = "/" + org;
    const organizationLink = page.getByRole("link", { name: "Open organization " + org });
    await organizationLink.focus();
    await organizationLink.press("Enter");
    await expect(page).toHaveURL(baseURL + organizationPath);
    await expect(page.locator(".org-page")).toBeVisible();

    await page.goto(repositoryPath);
    await expect(page.locator(".code-layout")).toBeVisible();
    await navigateWithRepositoryLock(organizationPath, async () => {
      await page.goto(organizationPath, { waitUntil: "commit" });
    }, async () => await expect(page.locator(".org-page")).toBeVisible());
  });
});

async function expectClientRouteTransition(
  page: Page,
  link: Locator,
  matchesRscRequest: (url: URL) => boolean,
  verifyDestination: () => Promise<void>,
  activate?: () => Promise<void>,
  expectRepositoryProgress = true,
): Promise<void> {
  let documentNavigations = 0;
  const documentNavigationUrls: string[] = [];
  let rscRequests = 0;
  const trackDocumentNavigation = (request: import("@playwright/test").Request) => {
    if (request.isNavigationRequest() && request.resourceType() === "document") {
      documentNavigations++;
      documentNavigationUrls.push(request.url());
    }
    if (matchesRscRequest(new URL(request.url()))) rscRequests++;
  };

  if (expectRepositoryProgress) {
    await page.evaluate(() => {
      document.documentElement.dataset.forgeRepoProgressSeen = "false";
      const observer = new MutationObserver(() => {
        if (!document.querySelector('.repo-navigation-progress[aria-label="Loading repository"]:not([hidden])')) return;
        document.documentElement.dataset.forgeRepoProgressSeen = "true";
        observer.disconnect();
      });
      observer.observe(document.documentElement, { attributes: true, childList: true, subtree: true });
      (window as Window & { forgeRepoProgressObserver?: MutationObserver }).forgeRepoProgressObserver = observer;
    });
  }
  page.on("request", trackDocumentNavigation);
  try {
    if (activate) await activate();
    else await link.click();
    if (expectRepositoryProgress) {
      await expect.poll(async () => {
        if (documentNavigations > 0) return "document-navigation";
        try {
          return await page.evaluate(() => document.documentElement.dataset.forgeRepoProgressSeen);
        } catch {
          // A bounded document fallback destroys the old execution context before
          // the browser request listener increments documentNavigations.
          return "document-navigation";
        }
      }).toBeTruthy();
    }
    await verifyDestination();
    if (expectRepositoryProgress) {
      await expect(page.locator('.repo-navigation-progress[aria-label="Loading repository"]')).toBeHidden();
    }
    expect(documentNavigations, `Unexpected document navigations: ${documentNavigationUrls.join(", ")}`).toBeLessThanOrEqual(1);
    expect(rscRequests).toBeGreaterThan(0);
  } finally {
    page.off("request", trackDocumentNavigation);
    if (expectRepositoryProgress) {
      try {
        await page.evaluate(() => {
          (window as Window & { forgeRepoProgressObserver?: MutationObserver }).forgeRepoProgressObserver?.disconnect();
          delete document.documentElement.dataset.forgeRepoProgressSeen;
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!message.includes("Execution context was destroyed") && !message.includes("Cannot find context with specified id")) {
          throw error;
        }
      }
    }
  }
}

async function expectClientHistoryNavigation(
  page: Page,
  direction: "back" | "forward",
  verifyDestination: () => Promise<void>,
): Promise<void> {
  let documentNavigations = 0;
  const trackDocumentNavigation = (request: import("@playwright/test").Request) => {
    if (request.isNavigationRequest() && request.resourceType() === "document") documentNavigations++;
  };
  page.on("request", trackDocumentNavigation);
  try {
    if (direction === "back") await page.goBack();
    else await page.goForward();
    await verifyDestination();
    await expect(page.locator('.repo-navigation-progress[aria-label="Loading repository"]')).toBeHidden();
    expect(documentNavigations).toBeLessThanOrEqual(1);
  } finally {
    page.off("request", trackDocumentNavigation);
  }
}

async function captureResponsiveUi(page: Page, screen: string): Promise<void> {
  const screenshotDir = path.join(tmpdir(), "forge-ui-review");
  await mkdir(screenshotDir, { recursive: true });

  for (const theme of ["dark", "light"] as const) {
    await page.context().addCookies([{ name: "forge-theme", value: theme, url: baseURL }]);
    await page.reload();
    await expect(page.locator("html")).toHaveClass(theme);

    for (const viewport of [
      { label: "desktop", width: 1280, height: 800 },
      { label: "mobile", width: 390, height: 844 },
      { label: "small-mobile", width: 320, height: 720 },
    ]) {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      const documentWidth = await page.evaluate(() => document.documentElement.scrollWidth);
      expect(documentWidth, `${screen} ${theme} layout overflows at ${viewport.width}px`).toBeLessThanOrEqual(viewport.width + 1);
      await page.screenshot({
        path: path.join(screenshotDir, `${screen}-${theme}-${viewport.label}.png`),
        animations: "disabled",
      });
    }
  }

  await page.setViewportSize({ width: 1280, height: 800 });
}

test.afterAll(async () => {
  if (reviewerContext) await reviewerContext.close();
  if (workDir) await rm(workDir, { recursive: true, force: true });
  if (approvalScopeDir) await rm(approvalScopeDir, { recursive: true, force: true });
  if (browserSshKeyDir) await rm(browserSshKeyDir, { recursive: true, force: true });
});

async function verifyGlobalSearchRaceRecovery(page: Page): Promise<void> {
  let releaseSlowQuery = () => {};
  let releaseStaleMode = () => {};
  let finishSlowQuery = () => {};
  let finishStaleMode = () => {};
  let slowQueryStarted = false;
  let staleModeStarted = false;
  const slowQueryGate = new Promise<void>((resolve) => { releaseSlowQuery = resolve; });
  const staleModeGate = new Promise<void>((resolve) => { releaseStaleMode = resolve; });
  const slowQueryFinished = new Promise<void>((resolve) => { finishSlowQuery = resolve; });
  const staleModeFinished = new Promise<void>((resolve) => { finishStaleMode = resolve; });
  const searchEndpoint = "**/api/search";

  await page.route(searchEndpoint, async (route) => {
    const body = route.request().postDataJSON() as { q?: string; mode?: string };
    if (body.q === "slow query") {
      slowQueryStarted = true;
      try {
        await slowQueryGate;
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            results: [{ repo: `${org}/${repo}`, path: "src/slow.ts", branch: "main", lineStart: 1, lineEnd: 1, symbol: null, score: 0.9, snippet: "stale slow query result" }],
            mode: "semantic", embeddingModel: "browser-test", scanned: 1,
          }),
        });
      } catch {
        // The browser aborts this request as soon as the query changes.
      } finally {
        finishSlowQuery();
      }
      return;
    }
    if (body.q === "stale semantic query" && body.mode !== "literal") {
      staleModeStarted = true;
      try {
        await staleModeGate;
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            results: [{ repo: `${org}/${repo}`, path: "src/stale.ts", branch: "main", lineStart: 1, lineEnd: 1, symbol: null, score: 0.9, snippet: "stale semantic result" }],
            mode: "semantic", embeddingModel: "browser-test", scanned: 1,
          }),
        });
      } catch {
        // Changing search mode aborts this semantic request.
      } finally {
        finishStaleMode();
      }
      return;
    }
    if (body.mode === "literal") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ matches: [{ path: "src/literal.ts", branch: "main", line: 42, content: "current literal result" }], repo: `${org}/${repo}`, truncated: false }),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        results: [{ repo: `${org}/${repo}`, path: "src/fast.ts", branch: "main", lineStart: 1, lineEnd: 1, symbol: null, score: 0.9, snippet: "current fast query result" }],
        mode: "semantic", embeddingModel: "browser-test", scanned: 1,
      }),
    });
  });

  try {
    const query = page.getByLabel("Search code");
    const search = page.getByRole("button", { name: "Search", exact: true });
    await query.fill("slow query");
    await search.click();
    await expect.poll(() => slowQueryStarted).toBe(true);

    await query.fill("fast query");
    await expect(search).toBeEnabled();
    await search.click();
    await expect(page.locator("pre").filter({ hasText: "current fast query result" })).toBeVisible();
    releaseSlowQuery();
    await slowQueryFinished;
    await expect(page.locator("pre").filter({ hasText: "stale slow query result" })).toHaveCount(0);

    await query.fill("stale semantic query");
    await search.click();
    await expect.poll(() => staleModeStarted).toBe(true);
    await page.getByRole("button", { name: "Literal / regex" }).click();
    await expect(page.getByRole("button", { name: "Literal / regex" })).toHaveAttribute("aria-pressed", "true");
    await expect(search).toBeEnabled();
    await search.click();
    await expect(page.locator("pre").filter({ hasText: "current literal result" })).toBeVisible();
    releaseStaleMode();
    await staleModeFinished;
    await expect(page.locator("pre").filter({ hasText: "stale semantic result" })).toHaveCount(0);
  } finally {
    releaseSlowQuery();
    releaseStaleMode();
    await page.unroute(searchEndpoint);
  }
}

async function verifySemanticIndexRecovery(page: Page): Promise<void> {
  const indexEndpoint = `**/api/${org}/${repo}/index*`;
  const branchesEndpoint = `**/api/${org}/${repo}/branches`;
  const askEndpoint = `**/api/${org}/${repo}/ask`;
  const stateByBranch: Record<string, {
    branch: string;
    status: "failed" | "queued" | "stale" | "ready";
    currentCommitSha: string;
    indexedCommitSha: string;
    providerMatches: boolean;
    provider: string;
    model: string;
    dimension: number;
    failureReason: string | null;
    needsReindex: boolean;
    canRebuild: boolean;
  }> = {
    main: {
      branch: "main",
      status: "failed",
      currentCommitSha: "a".repeat(40),
      indexedCommitSha: "a".repeat(40),
      providerMatches: true,
      provider: "Local hashing",
      model: "local-hash-v1",
      dimension: 256,
      failureReason: "Check worker logs and embedding provider settings, then retry the index.",
      needsReindex: true,
      canRebuild: true,
    },
    "feature/semantic-search": {
      branch: "feature/semantic-search",
      status: "stale",
      currentCommitSha: "c".repeat(40),
      indexedCommitSha: "b".repeat(40),
      providerMatches: false,
      provider: "OpenAI-compatible API",
      model: "previous-model",
      dimension: 768,
      failureReason: null,
      needsReindex: true,
      canRebuild: true,
    },
  };
  const remainingQueuedPolls = new Map<string, number>();
  const rebuildBranches: string[] = [];
  const askBranches: string[] = [];
  let signalSlowAskStarted: (() => void) | undefined;
  const slowAskStarted = new Promise<void>((resolve) => { signalSlowAskStarted = resolve; });
  let finishSlowAsk: (() => void) | undefined;
  const slowAskGate = new Promise<void>((resolve) => { finishSlowAsk = resolve; });
  const branchesRoute = async (route: Route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ branches: ["main", "feature/semantic-search"], defaultBranch: "main" }),
    });
  };
  const handleIndexRequest = async (route: Route) => {
    if (route.request().method() === "POST") {
      const payload = route.request().postDataJSON() as { branch?: string };
      const branch = payload.branch ?? "main";
      const state = stateByBranch[branch]!;
      rebuildBranches.push(branch);
      state.status = "queued";
      state.needsReindex = false;
      remainingQueuedPolls.set(branch, 10);
      await route.fulfill({ status: 202, contentType: "application/json", body: JSON.stringify({ status: "queued", branch }) });
    } else {
      const branch = new URL(route.request().url()).searchParams.get("branch") ?? "main";
      const state = stateByBranch[branch]!;
      const remaining = remainingQueuedPolls.get(branch) ?? 0;
      if (state.status === "queued" && remaining === 0) {
        state.status = "ready";
        state.indexedCommitSha = state.currentCommitSha;
        state.providerMatches = true;
        state.provider = "Local hashing";
        state.model = "local-hash-v1";
        state.dimension = 256;
      }
      else if (state.status === "queued") remainingQueuedPolls.set(branch, remaining - 1);
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(state) });
    }
  };
  const handleAskRequest = async (route: Route) => {
    const payload = route.request().postDataJSON() as { branch?: string; question?: string };
    askBranches.push(payload.branch ?? "");
    if (payload.question === "slow branch answer") {
      signalSlowAskStarted?.();
      await slowAskGate;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          question: payload.question,
          answer: "Late answer from the old branch.",
          citations: [],
          confidence: 0.9,
          mode: "heuristic",
        }),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        question: "How does this branch work?",
        answer: "Answer from the selected feature branch.",
        citations: [],
        confidence: 0.9,
        mode: "heuristic",
      }),
    });
  };

  await page.route(branchesEndpoint, branchesRoute);
  await page.route(indexEndpoint, handleIndexRequest);
  await page.route(askEndpoint, handleAskRequest);
  try {
    await page.goto(`/${org}/${repo}/ask`);
    await expect(page.getByRole("heading", { name: "Ask the codebase" })).toBeVisible();
    await expect(page.getByText("Index rebuild failed")).toBeVisible();
    await expect(page.getByText("Check worker logs and embedding provider settings, then retry the index.")).toBeVisible();
    await expect(page.getByText("Provider: Local hashing")).toBeVisible();
    await expect(page.getByText("Model: local-hash-v1")).toBeVisible();
    await expect(page.getByText("256-dimension vectors")).toBeVisible();
    await page.getByRole("button", { name: "Rebuild index" }).click();
    await expect(page.getByText("Indexing this branch…")).toBeVisible();
    remainingQueuedPolls.set("main", 0);
    await expect(page.getByText("Index is up to date")).toBeVisible({ timeout: 15_000 });
    expect(rebuildBranches).toEqual(["main"]);

    await page.getByLabel("Branch").selectOption("feature/semantic-search");
    await expect(page).toHaveURL(/branch=feature%2Fsemantic-search/);
    await expect(page.getByText("The embedding provider changed. Rebuild this branch's index before asking questions.")).toBeVisible();
    await expect(page.getByRole("link", { name: "bbbbbbb" })).toBeVisible();
    await expect(page.getByText("Provider: OpenAI-compatible API")).toBeVisible();
    await expect(page.getByText("Model: previous-model")).toBeVisible();
    await page.getByRole("button", { name: "Rebuild index" }).click();
    await expect(page.getByText("Indexing this branch…")).toBeVisible();
    remainingQueuedPolls.set("feature/semantic-search", 0);
    await expect(page.getByText("Index is up to date")).toBeVisible({ timeout: 15_000 });
    expect(rebuildBranches).toEqual(["main", "feature/semantic-search"]);

    await page.getByPlaceholder("Where is auth handled and how does it fail?").fill("How does this branch work?");
    await page.getByRole("button", { name: "Ask", exact: true }).click();
    await expect(page.getByText("Answer from the selected feature branch.")).toBeVisible();
    expect(askBranches).toEqual(["feature/semantic-search"]);

    await page.getByPlaceholder("Where is auth handled and how does it fail?").fill("slow branch answer");
    await page.getByRole("button", { name: "Ask", exact: true }).click();
    await slowAskStarted;
    await page.getByLabel("Branch").selectOption("main");
    finishSlowAsk?.();
    await expect(page.getByLabel("Branch")).toHaveValue("main");
    await expect(page.getByText("Late answer from the old branch.")).toHaveCount(0);
    expect(askBranches).toEqual(["feature/semantic-search", "feature/semantic-search"]);
  } finally {
    finishSlowAsk?.();
    await page.unroute(branchesEndpoint, branchesRoute);
    await page.unroute(indexEndpoint, handleIndexRequest);
    await page.unroute(askEndpoint, handleAskRequest);
  }
}

async function verifySemanticBranchLoadRecovery(page: Page): Promise<void> {
  const branchesEndpoint = `**/api/${org}/${repo}/branches`;
  let requests = 0;
  const handleBranchesRequest = async (route: Route) => {
    requests++;
    if (requests === 1 || requests === 5) {
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ error: "branch service is temporarily unavailable" }),
      });
      return;
    }
    const branches = requests === 2
      ? []
      : requests === 4
        ? ["main", "feature/gone"]
        : ["main"];
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ branches, defaultBranch: "main" }),
    });
  };

  await page.route(branchesEndpoint, handleBranchesRequest);
  try {
    await page.goto(`/${org}/${repo}/ask`);
    await expect(page.getByText("Branch list unavailable")).toBeVisible();
    await expect(page.getByRole("alert").getByText("branch service is temporarily unavailable")).toBeVisible();
    await page.getByRole("button", { name: "Retry branch list" }).click();
    await expect(page.getByText("No branches yet")).toBeVisible();
    await expect(page.getByRole("status").getByText("This repository has no branches to index yet.")).toBeVisible();
    await page.getByRole("button", { name: "Reload branches" }).click();
    await expect(page.getByText("Index is up to date")).toBeVisible({ timeout: 10_000 });
    expect(requests).toBe(3);

    await page.goto(`/${org}/${repo}/ask?branch=feature%2Fgone`);
    await expect(page.getByText("Branch list unavailable")).toBeVisible();
    await expect(page.getByRole("alert").getByText("branch service is temporarily unavailable")).toBeVisible();
    await expect(page.getByLabel("Branch")).toBeDisabled();
    await expect(page.getByRole("button", { name: "Ask", exact: true })).toBeDisabled();
    await page.getByRole("button", { name: "Retry branch list" }).click();
    await expect(page.getByRole("status").getByText(/Branch “feature\/gone” is no longer available/)).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`/${org}/${repo}/ask$`));
    await expect(page.getByText("Index is up to date")).toBeVisible();
    expect(requests).toBe(6);
  } finally {
    await page.unroute(branchesEndpoint, handleBranchesRequest);
  }
}

async function register(page: Page, account: typeof owner): Promise<void> {
  await page.goto("/login");
  await page.getByRole("button", { name: "Need an account? Register" }).click();
  await page.getByLabel("Email").fill(account.email);
  await page.getByLabel("Name").fill(account.name);
  const handleInput = page.getByLabel("Handle");
  await handleInput.fill("invalid/handle");
  expect(await handleInput.evaluate((input) => (input as HTMLInputElement).validity.patternMismatch)).toBe(true);
  await handleInput.fill(account.handle);
  await page.getByLabel("Password", { exact: true }).fill(account.password);
  await page.getByRole("button", { name: "Show password" }).click();
  await expect(page.getByLabel("Password", { exact: true })).toHaveAttribute("type", "text");
  await page.getByRole("button", { name: "Hide password" }).click();
  await expect(page.getByLabel("Password", { exact: true })).toHaveAttribute("type", "password");
  const responsePromise = page.waitForResponse((response) => response.url().endsWith("/api/auth/register"));
  await page.getByRole("button", { name: "Create account" }).click();
  const response = await responsePromise;
  const result = await response.json().catch(() => ({})) as { error?: string };
  expect(response.ok(), `registration failed: HTTP ${response.status()} ${result.error ?? ""}`).toBe(true);
  await expect(page).not.toHaveURL(/\/login/);
}

function createBrowserAccount(prefix: string): typeof owner {
  const unique = randomBytes(6).toString("hex");
  return {
    email: `${prefix}-${unique}@example.test`,
    name: `Browser ${prefix}`,
    handle: `browser${prefix}${unique}`,
    password: `${randomBytes(24).toString("base64url")}Aa1!`,
  };
}

async function signIn(page: Page, account: typeof owner): Promise<void> {
  await page.goto("/login");
  await page.getByLabel("Email").fill(account.email);
  await page.getByLabel("Password", { exact: true }).fill(account.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).not.toHaveURL(/\/login/);
}

async function repositoryNavigationFallbackCount(page: Page, reason: "route_not_committed" | "content_not_rendered"): Promise<number> {
  const response = await page.request.get(`${baseURL}/metrics`);
  expect(response.ok()).toBe(true);
  const metrics = await response.text();
  const count = new RegExp(`^forge_repo_navigation_fallback_total\\{reason="${reason}"\\} (\\d+)$`, "m").exec(metrics)?.[1];
  expect(count).toBeDefined();
  return Number(count);
}

async function seedDefaultBranch(): Promise<void> {
  workDir = await mkdtemp(path.join(tmpdir(), "forge-browser-git-"));
  await exec("git", ["clone", `${baseURL}/git/${org}/${repo}.git`, workDir]);
  await writeFile(path.join(workDir, "search-target.txt"), `${sentinel}\nA stable browser test result for semantic search.\n`);
  await mkdir(path.join(workDir, "src"), { recursive: true });
  await writeFile(path.join(workDir, "src", "engine.ts"), "export const browserFixture = true;\n");
  await exec("git", ["-C", workDir, "add", "."]);
  await exec("git", ["-C", workDir, "-c", "user.name=Browser Owner", "-c", "user.email=browser-owner@example.test", "commit", "-m", "Seed browser search content"]);
  await writeFile(path.join(workDir, "README.md"), "# Browser fixture\n\nA repository for browser coverage.\n");
  await exec("git", ["-C", workDir, "add", "README.md"]);
  await exec("git", ["-C", workDir, "-c", "user.name=Browser Owner", "-c", "user.email=browser-owner@example.test", "commit", "-m", "Add browser project overview"]);
  await exec("git", ["-C", workDir, "push", authenticatedGitUrl(), "HEAD:main"], { env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
}

async function ensurePullRequestFixture(page: Page): Promise<void> {
  const database = new pg.Client({ connectionString: browserDatabaseUrl() });
  let accountExists = false;
  let repositoryExists = false;
  try {
    await database.connect();
    accountExists = (await database.query("SELECT 1 FROM users WHERE handle = $1", [owner.handle])).rowCount === 1;
    repositoryExists = (await database.query(
      "SELECT 1 FROM repositories r JOIN organizations o ON o.id = r.org_id WHERE o.slug = $1 AND r.name = $2",
      [org, repo],
    )).rowCount === 1;
  } finally {
    await database.end();
  }

  if (accountExists) await signIn(page, owner);
  else await register(page, owner);

  if (!repositoryExists) {
    const response = await page.request.post(`${baseURL}/api/repos`, {
      data: { orgSlug: org, name: repo, description: "Pull request browser fixture", visibility: "public" },
    });
    expect(response.ok(), `pull request fixture repository creation returned HTTP ${response.status()}`).toBe(true);
  }

  if (!ownerPat) {
    const tokenResponse = await page.request.post(`${baseURL}/api/pats`, {
      data: { name: "browser-pr-fixture", scopes: ["repo:read", "repo:write"] },
    });
    expect(tokenResponse.ok(), `pull request fixture token creation returned HTTP ${tokenResponse.status()}`).toBe(true);
    ownerPat = ((await tokenResponse.json()) as { token: string }).token;
  }

  if (!(await exec("git", ["ls-remote", `${baseURL}/git/${org}/${repo}.git`, "refs/heads/main"])).stdout.trim()) {
    await seedDefaultBranch();
  }
}

async function verifyRouteErrorRecovery(page: Page, scenario: {
  table: "branches" | "organizations";
  route: string;
  title: string;
  description: string;
  assertRecovered: () => Promise<void>;
}): Promise<void> {
  const blocker = new pg.Client({ connectionString: browserDatabaseUrl() });
  await blocker.connect();
  const backupTable = `${scenario.table}_retry_fixture`;
  let renamed = false;

  try {
    await blocker.query(`ALTER TABLE "${scenario.table}" RENAME TO "${backupTable}"`);
    renamed = true;
    await page.goto(scenario.route, { waitUntil: "domcontentloaded" });
    await expect(page.getByRole("heading", { name: scenario.title })).toBeVisible();
    await expect(page.getByRole("alert", { name: scenario.title })).toContainText(scenario.description);
    await expect(page.getByRole("heading", { name: scenario.title })).toBeFocused();
  } finally {
    try {
      if (renamed) {
        await blocker.query(`ALTER TABLE "${backupTable}" RENAME TO "${scenario.table}"`);
        await blocker.query(`SELECT count(*) FROM "${scenario.table}"`);
      }
    } finally {
      await blocker.end();
    }
  }

  await page.getByRole("button", { name: "Try again" }).click();
  await scenario.assertRecovered();
  await expect(page.getByRole("heading", { name: scenario.title })).toHaveCount(0);
}

async function pushFeatureBranch(): Promise<void> {
  if (!workDir) {
    workDir = await mkdtemp(path.join(tmpdir(), "forge-browser-pr-git-"));
    await exec("git", ["clone", `${baseURL}/git/${org}/${repo}.git`, workDir]);
  }
  await exec("git", ["-C", workDir, "checkout", "-b", "feature-browser"]);
  await writeFile(path.join(workDir, "reviewed-change.txt"), "A browser reviewer will approve this change.\n");
  await exec("git", ["-C", workDir, "add", "."]);
  await exec("git", ["-C", workDir, "-c", "user.name=Browser Owner", "-c", "user.email=browser-owner@example.test", "commit", "-m", "Add browser-reviewed change"]);
  await exec("git", ["-C", workDir, "push", authenticatedGitUrl(), "HEAD:feature-browser"], { env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
}

function authenticatedGitUrl(repository = repo): string {
  const url = new URL(`/git/${org}/${repository}.git`, baseURL);
  url.username = owner.handle;
  url.password = ownerPat;
  return url.toString();
}

function totp(secret: string, counterOffset = 0): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const bytes: number[] = [];
  let bits = 0;
  let buffer = 0;
  for (const char of secret.replace(/=+$/, "").toUpperCase()) {
    const value = alphabet.indexOf(char);
    if (value < 0) throw new Error("Invalid base32 TOTP secret");
    buffer = (buffer << 5) | value;
    bits += 5;
    if (bits >= 8) {
      bytes.push((buffer >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  const key = Buffer.from(bytes);
  const counter = BigInt(Math.floor(Date.now() / 30_000) + counterOffset);
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(counter);
  const digest = createHmac("sha1", key).update(message).digest();
  const offset = digest[digest.length - 1]! & 0x0f;
  const binary = ((digest[offset]! & 0x7f) << 24)
    | ((digest[offset + 1]! & 0xff) << 16)
    | ((digest[offset + 2]! & 0xff) << 8)
    | (digest[offset + 3]! & 0xff);
  return String(binary % 1_000_000).padStart(6, "0");
}
