import { renameSync, writeFileSync } from "node:fs";

/** @type {import("next").NextConfig} */
const distDir = process.env.FORGE_NEXT_DIST_DIR ?? ".next";

// Next.js appends its generated route types to the project tsconfig on every
// dev/build. The test suites isolate Next's output in per-run dist directories;
// point TypeScript setup at a disposable config in that case so the checked-in
// tsconfig.json never accumulates test paths.
let tsconfigPath = "tsconfig.json";
if (distDir !== ".next") {
  tsconfigPath = "tsconfig.next.json";
  const temp = `${tsconfigPath}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify({ extends: "./tsconfig.json" }, null, 2)}\n`);
  renameSync(temp, tsconfigPath);
}

const nextConfig = {
  // Allow browser tests to run alongside a developer server without sharing
  // Next's mutable development output directory.
  distDir,
  typescript: { tsconfigPath },
  // The custom Node server (src/server/server.ts) already handles /git/* and internal hooks.
  // Next only serves the UI. Websockets/SSE pass through the custom server.
  reactStrictMode: true,
};

export default nextConfig;
