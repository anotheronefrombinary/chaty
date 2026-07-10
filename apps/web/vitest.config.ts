import { defineConfig } from "vitest/config";

/**
 * Web unit/integration tests (SPEC §4/§5/§14.1). A few tests exercise the real
 * reservation SQL against the live `chaty` database (atomicity is a DB property,
 * not mockable), so they run sequentially and load /var/chaty/.env for the
 * chaty_app DATABASE_URL, ANON_TOKEN_SECRET, and MODEL_PROVIDER=mock. Each test
 * provisions and tears down its own throwaway tenant — it never touches seed data.
 */
export default defineConfig({
  test: {
    environment: "node",
    setupFiles: ["./test/setup-env.ts"],
    fileParallelism: false,
    include: ["src/**/*.test.ts"],
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
