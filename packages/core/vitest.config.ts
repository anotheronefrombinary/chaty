import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    setupFiles: ["./vitest.setup.ts"],
    // DB-backed suites (products service, CSV import) talk to the local
    // Postgres from CLAUDE.md — allow for slow cold pools.
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
