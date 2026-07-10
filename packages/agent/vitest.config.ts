import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    setupFiles: ["./vitest.setup.ts"],
    // The tool-desc suite talks to the local Postgres from CLAUDE.md via
    // @chaty/core — allow for slow cold pools. Pure suites (render, lint)
    // ignore this.
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
