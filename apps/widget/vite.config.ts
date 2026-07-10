/**
 * ONE `vite build` produces BOTH widget outputs into apps/widget/dist (SPEC §8):
 *
 *   dist/embed.js        the vanilla-TS loader (IIFE, classic <script>, <30 KB)
 *   dist/w/index.html    the Preact chat app, fully inlined (vite-plugin-singlefile)
 *   dist/demo.html       a local test page embedding the loader against chaty.ge
 *
 * The PRIMARY build (this default config) is the iframe app — so `vite` dev also
 * serves the chat UI. A tiny plugin then runs a SECOND, programmatic Vite build
 * (configFile:false → no recursion) for the loader in `closeBundle`, and writes
 * the demo page. Two very different outputs (an inlined HTML app vs. a single
 * classic-script IIFE) can't share one Rollup/Rolldown output, so this split is
 * deliberate — and it keeps the client-facing `build` script a plain `vite build`.
 */
import { resolve } from "node:path";
import { writeFileSync } from "node:fs";
import { build, defineConfig, type Plugin } from "vite";
import preact from "@preact/preset-vite";
import { viteSingleFile } from "vite-plugin-singlefile";

const ROOT = process.cwd();
const DIST = resolve(ROOT, "dist");
const APP_URL = process.env.NEXT_PUBLIC_APP_URL?.replace(/\/+$/, "") || "https://app.chaty.ge";

/** Build the loader + write demo.html once the app build has finished. */
function buildLoaderPlugin(): Plugin {
  let ran = false;
  return {
    name: "chaty-build-loader",
    apply: "build",
    async closeBundle() {
      if (ran) return; // guard against multiple invocations in one process
      ran = true;

      await build({
        configFile: false,
        root: ROOT,
        define: { __CHATY_APP_URL__: JSON.stringify(APP_URL) },
        build: {
          outDir: DIST,
          emptyOutDir: false, // keep dist/w produced by the primary build
          target: "es2019",
          minify: "esbuild",
          cssCodeSplit: false,
          reportCompressedSize: false,
          lib: {
            entry: resolve(ROOT, "src/embed.ts"),
            formats: ["iife"],
            name: "ChatyWidget",
            fileName: () => "embed.js",
          },
        },
      });

      writeFileSync(resolve(DIST, "demo.html"), demoHtml(), "utf8");
    },
  };
}

/** A standalone page for eyeballing the built loader against the live app. */
function demoHtml(): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>chaty widget — demo</title>
    <style>
      body { font-family: -apple-system, system-ui, sans-serif; margin: 0; padding: 48px; color: #1f2430; background: #fafafa; }
      main { max-width: 640px; margin: 0 auto; }
      code { background: #eef; padding: 2px 6px; border-radius: 6px; }
      .note { color: #6b7280; font-size: 14px; line-height: 1.5; }
    </style>
  </head>
  <body>
    <main>
      <h1>chaty widget demo</h1>
      <p class="note">
        This page loads the locally built <code>./embed.js</code> and points its iframe at
        <code>${APP_URL}</code> via <code>data-app-url</code>. Replace <code>data-key</code>
        with a live tenant public key to talk to a real agent. The launcher is bottom-right.
      </p>
    </main>
    <!-- Local loader build, iframe/app served by the live app. Swap data-key for a real pk_. -->
    <script
      src="./embed.js"
      data-key="pk_live_REPLACE_ME"
      data-app-url="${APP_URL}"
      async
    ></script>
  </body>
</html>
`;
}

export default defineConfig({
  root: ROOT,
  base: "./",
  plugins: [preact(), viteSingleFile(), buildLoaderPlugin()],
  build: {
    outDir: resolve(DIST, "w"),
    emptyOutDir: true,
    target: "es2019",
    // vite-plugin-singlefile inlines JS+CSS into a single dist/w/index.html.
  },
});
