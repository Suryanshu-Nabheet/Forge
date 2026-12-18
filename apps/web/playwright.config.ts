import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { defineConfig } from "@playwright/test";
import { browserDatabaseUrl } from "./tests/browser/database";

const port = Number(process.env.FORGE_BROWSER_PORT ?? 3100);
const sshPort = Number(process.env.FORGE_BROWSER_SSH_PORT ?? 2222);
const baseURL = `http://127.0.0.1:${port}`;
const storageRoot = process.env.FORGE_BROWSER_STORAGE_ROOT
  ?? path.join(os.tmpdir(), `forge-browser-e2e-${process.pid}`);
const systemChromium = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
  ?? (existsSync("/usr/bin/chromium") ? "/usr/bin/chromium" : undefined);

process.env.FORGE_BROWSER_TEST_BASE_URL = baseURL;
process.env.FORGE_BROWSER_STORAGE_ROOT = storageRoot;
process.env.FORGE_BROWSER_SSH_PORT = String(sshPort);

export default defineConfig({
  testDir: "./tests/browser",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 120_000,
  expect: { timeout: 10_000 },
  reporter: "list",
  outputDir: "./test-results",
  use: {
    baseURL,
    browserName: "chromium",
    headless: true,
    viewport: { width: 1280, height: 800 },
    screenshot: "only-on-failure",
    trace: "retain-on-failure",
    launchOptions: {
      args: ["--no-sandbox"],
      ...(systemChromium ? { executablePath: systemChromium } : {}),
    },
  },
  webServer: {
    // Playwright starts webServer before global setup, so provision the
    // isolated database as part of server startup before the app connects.
    command: "pnpm exec tsx tests/browser/prepare-database.ts && pnpm exec next build && pnpm exec tsx src/server/server.ts",
    url: `${baseURL}/login`,
    cwd: process.cwd(),
    timeout: 600_000,
    reuseExistingServer: false,
    env: {
      ...process.env,
      DATABASE_URL: browserDatabaseUrl(),
      FORGE_EXTERNAL_URL: baseURL,
      FORGE_TRUSTED_PROXY_CIDRS: "127.0.0.1/32",
      FORGE_NEXT_DIST_DIR: ".next-browser-e2e",
      FORGE_STORAGE_ROOT: storageRoot,
      FORGE_PORT: String(port),
      FORGE_SSH_PORT: String(sshPort),
      FORGE_SECRET: "forge-browser-test-secret-not-for-production",
      FORGE_HOOK_TOKEN: "forge-browser-test-hook-token",
      FORGE_SIGNUP_RATE_LIMIT: "1000",
      FORGE_TEST_ROOT_LAYOUT_ERROR: "1",
      ANTHROPIC_API_KEY: "",
      NODE_ENV: "production",
    },
  },
});
