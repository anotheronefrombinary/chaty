import path from "node:path";
import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Statically typed <Link>/router APIs (stable, top-level in Next 16).
  typedRoutes: true,
  // Self-contained server build for the Docker image (node .next/standalone/server.js).
  output: "standalone",
  // Monorepo: trace files from the workspace root so standalone output
  // includes hoisted node_modules from /var/chaty.
  outputFileTracingRoot: path.join(__dirname, "../.."),
  // Workspace packages export raw .ts (see packages/*/package.json exports) —
  // they must be transpiled by the app build. Their sources use extensionless
  // relative imports (bundler resolution), which Turbopack resolves natively.
  // Client code must import "@chaty/core/csv/parse" (browser-safe), never the
  // "./csv" barrel — that chains to @chaty/db → pg → node:net.
  transpilePackages: ["@chaty/core", "@chaty/db"],
  // Explicit empty config: Turbopack needs no tuning, and its presence tells
  // Next 16 the webpack block below is only the --webpack fallback.
  turbopack: {},
  // Fallback for `next build --webpack`: register the "@/*" alias directly.
  webpack: (config) => {
    config.resolve ??= {};
    config.resolve.alias = {
      ...config.resolve.alias,
      "@": path.join(__dirname, "src"),
    };
    return config;
  },
  reactStrictMode: true,
  poweredByHeader: false,
};

export default nextConfig;
