import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // One live database — run test files sequentially so probes never
    // interleave with another file's fixture writes.
    fileParallelism: false,
    globalSetup: ["./setup.ts"],
    // globalSetup spawns the @chaty/db migrator; give hooks headroom in CI.
    testTimeout: 30_000,
    hookTimeout: 120_000,
  },
});
