import { spawn } from "node:child_process";
import { readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import pg from "pg";
import { browserAdminDatabaseUrl, browserDatabaseUrl, BROWSER_TEST_DB } from "./database";
import { freePort } from "../free-port";

// Validate the source/target database boundary before any cleanup can run.
browserDatabaseUrl();

const storageRoot = path.join(os.tmpdir(), `forge-browser-e2e-${process.pid}`);
const tsconfigPath = path.join(process.cwd(), "tsconfig.json");
const originalTsconfig = await readFile(tsconfigPath);
const env = {
  ...process.env,
  FORGE_BROWSER_STORAGE_ROOT: storageRoot,
  FORGE_BROWSER_SSH_PORT: String(await freePort()),
};
const testArgs = process.argv.slice(2);
if (testArgs[0] === "--") testArgs.shift();
const child = spawn("pnpm", ["exec", "playwright", "test", "--config=playwright.config.ts", ...testArgs], {
  cwd: process.cwd(),
  env,
  stdio: "inherit",
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    child.kill(signal);
  });
}

let exitCode = 1;
try {
  const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  exitCode = result.code ?? (result.signal === "SIGINT" ? 130 : result.signal === "SIGTERM" ? 143 : 1);
} catch (error) {
  console.error("[browser-test] failed to start Playwright:", error);
} finally {
  try {
    const admin = new pg.Client({ connectionString: browserAdminDatabaseUrl() });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS "${BROWSER_TEST_DB}" WITH (FORCE)`);
    await admin.end();
  } catch (error) {
    console.error("[browser-test] failed to drop the isolated test database:", error);
    if (exitCode === 0) exitCode = 1;
  }
  await writeFile(tsconfigPath, originalTsconfig);
  await rm(path.join(process.cwd(), "tsconfig.next.json"), { force: true });
  await rm(storageRoot, { recursive: true, force: true });
  await rm(path.join(process.cwd(), ".next-browser-e2e"), { recursive: true, force: true });
}

process.exitCode = exitCode;
