import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Allow browser tests to run alongside a developer server without sharing
  // Next's mutable development output directory.
  distDir: process.env.FORGE_NEXT_DIST_DIR ?? ".next",
  // The custom Node server (src/server/server.ts) already handles /git/* and internal hooks.
  // Next only serves the UI. Websockets/SSE pass through the custom server.
  reactStrictMode: true,
};

export default nextConfig;
