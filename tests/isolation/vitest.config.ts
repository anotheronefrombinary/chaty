import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // One live database — run test files sequentially so probes never
    // interleave with another file's fixture writes.
    fileParallelism: false,
    globalSetup: ["./setup.ts"],
    // globalSetup spawns the @chaty/db migrator; give hooks headroom in CI.
    // testTimeout sits ABOVE the api() request abort (60s, http-helpers.ts): the
    // first hit of a heavy route on a freshly-booted `next dev` pays a cold
    // Turbopack compile (/v1/chat pulls the whole agent graph), which under the
    // full sequential suite's accumulated load can approach the request ceiling —
    // a 30s per-test cap would guillotine that legitimately-slow first request
    // before the request itself times out. 90s bounds a truly hung test.
    testTimeout: 90_000,
    hookTimeout: 120_000,
  },
});
