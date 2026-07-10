/**
 * Vitest config, kept SEPARATE from vite.config.ts so the test runner never
 * triggers the app/loader build plugins. No DOM environment package (happy-dom /
 * jsdom) is installed for this package, so tests run in `node` and exercise the
 * pure seams (SSE parser, anon-token, config projection, embed-core helpers) plus
 * a tiny hand-rolled DOM double for the loader's inject/idempotency/postMessage.
 */
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
  },
});
