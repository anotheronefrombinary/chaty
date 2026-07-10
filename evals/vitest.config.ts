/**
 * Vitest config for the evals suites (SPEC §16.8 trap suite + §14.1 red-team,
 * run in CI per §16.8). evals/ is NOT a pnpm workspace package, so this config
 * is run through the agent package's already-installed vitest toolchain:
 *
 *   pnpm --filter @chaty/agent exec vitest run --config ../../evals/vitest.config.ts
 *
 * `root` is pinned to this directory so the suites here (not the packages') are
 * collected; `server.fs.allow` opens the repo root so the RELATIVE imports into
 * packages/* resolve (those workspace files resolve their own bare deps from
 * their own node_modules). Suites are DB-backed against the local Postgres and
 * share one seeded throwaway tenant, so file parallelism is off.
 *
 * Exported as a plain object (not `defineConfig`) on purpose: evals/ has no
 * node_modules chain, so a bare "vitest/config" import here would be flagged
 * unresolved by Vite's scanner. Vitest accepts a plain config object.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

export default {
  root: here,
  // Keep Vite's cache out of evals/ (which is not a package) — park it in the
  // agent package's node_modules, whose toolchain runs this config.
  cacheDir: path.resolve(here, "../packages/agent/node_modules/.vite-evals"),
  test: {
    include: ["**/*.test.ts"],
    setupFiles: [path.join(here, "vitest.setup.ts")],
    environment: "node",
    testTimeout: 60_000,
    hookTimeout: 60_000,
    // DB-backed suites share one seeded tenant — run files sequentially.
    fileParallelism: false,
  },
  server: {
    fs: { allow: [path.resolve(here, "..")] },
  },
};
