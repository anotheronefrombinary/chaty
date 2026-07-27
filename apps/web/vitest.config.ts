import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const here = path.dirname(fileURLToPath(import.meta.url));

/**
 * Web unit/integration tests (SPEC §4/§5/§14.1). A few tests exercise the real
 * reservation SQL against the live `chaty` database (atomicity is a DB property,
 * not mockable), so they run sequentially and load /var/chaty/.env for the
 * chaty_app DATABASE_URL, ANON_TOKEN_SECRET, and MODEL_PROVIDER=mock. Each test
 * provisions and tears down its own throwaway tenant — it never touches seed data.
 */
export default defineConfig({
  resolve: {
    // Mirrors tsconfig.json's "@/*" -> "./src/*" path mapping — Vite/Vitest
    // don't read tsconfig `paths` natively, and no tsconfig-paths plugin is
    // installed. Every PRIOR `@/...` import reached by a test file (e.g.
    // form-model.test.ts, notify.test.ts) was `import type`, erased before
    // Vite ever needed to resolve it at runtime, so this gap was latent
    // until SP1 task 9's channels-api.test.ts became the first test to pull
    // in a client `api.ts` module (channels-api.ts) that VALUE-imports
    // `apiFetch` from `@/lib/api`.
    alias: { "@": path.resolve(here, "./src") },
  },
  test: {
    environment: "node",
    setupFiles: ["./test/setup-env.ts"],
    fileParallelism: false,
    include: ["src/**/*.test.ts"],
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
