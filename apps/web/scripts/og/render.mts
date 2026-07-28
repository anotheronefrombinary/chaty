/**
 * Renders the brand assets Next serves by file convention:
 *
 *   src/app/icon.svg             favicon (theme-aware, vector)
 *   src/app/apple-icon.png       180×180 iOS home-screen icon
 *   src/app/opengraph-image.png  1200×630 link-preview card
 *
 * Run: `node apps/web/scripts/og/render.mts` (Node 24 strips the types; there
 * is no build step and no new dependency). The PNGs are COMMITTED — nothing in
 * CI or in `next build` runs this. Re-run it only when the mark, the palette or
 * the card copy changes, then commit the output.
 *
 * WHY NOT `next/og`
 * -----------------
 * satori (behind `next/og`) supports neither `oklch()` nor `color-mix()`, so
 * every token in globals.css would have to be re-entered as a hand-approximated
 * hex — a second source of truth for the brand colour, which DESIGN.md §2
 * exists to prevent. It also cannot reach Geist: `next/font` writes
 * content-hashed files under `.next/static/media` with no stable path.
 *
 * This script instead (a) reads the real tokens out of globals.css and converts
 * them with the CSS Color 4 reference maths (`lib/marketing/tokens.ts`), and
 * (b) rasterises through `sharp` 0.34.5 — ALREADY an apps/web dependency —
 * whose bundled librsvg/pango can typeset actual Geist once the TTF Next ships
 * for its own OG runtime is put in front of fontconfig.
 *
 * Geist ships in one weight (Regular), so the display lines are emboldened the
 * way a font engine does it: a hairline stroke in the fill colour under
 * `paint-order="stroke"`. That lands on Geist's 600 display weight (DESIGN.md
 * §3) without a second file. It is NOT a shadow — §4 still holds; no asset here
 * emits one.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

import {
  BRAND_MARK_PATHS,
  BRAND_MARK_STROKE_WIDTH,
} from "../../src/lib/marketing/brand-mark.ts";
import {
  over,
  readThemeTokens,
  rgbToHex,
} from "../../src/lib/marketing/tokens.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(here, "../../src/app");

/* ------------------------------------------------------------------ fonts */

/**
 * Next vendors a real Geist TTF for `@vercel/og`. It is an internal path, so
 * this fails loudly rather than silently falling back to a system grotesque:
 * a wordmark set in the wrong face is worse than no asset.
 */
function geistTtfPath(): string {
  const require_ = createRequire(import.meta.url);
  const nextPkg = require_.resolve("next/package.json");
  const ttf = path.join(
    path.dirname(nextPkg),
    "dist/compiled/@vercel/og/Geist-Regular.ttf",
  );
  if (!fs.existsSync(ttf)) {
    throw new Error(
      `Geist not found at ${ttf}. Next moved its vendored @vercel/og font; ` +
        `find the new path (or vendor a Geist TTF) before re-rendering — do ` +
        `not let fontconfig substitute another face.`,
    );
  }
  return ttf;
}

/** Point fontconfig at Geist ONLY, so no substitution can creep in. */
function useGeistOnly(): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chaty-og-fonts-"));
  fs.copyFileSync(geistTtfPath(), path.join(dir, "Geist-Regular.ttf"));
  const conf = path.join(dir, "fonts.conf");
  fs.writeFileSync(
    conf,
    `<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "fonts.dtd">
<fontconfig>
  <dir>${dir}</dir>
  <cachedir>${path.join(dir, "cache")}</cachedir>
</fontconfig>
`,
  );
  process.env.FONTCONFIG_FILE = conf;
}

/* ----------------------------------------------------------------- colours */

const dark = readThemeTokens("dark");
const light = readThemeTokens("light");

const BG = rgbToHex(dark.color("--background"));
const FG = rgbToHex(dark.color("--foreground"));
const MUTED = rgbToHex(dark.color("--muted-foreground"));
const BRAND_DARK = rgbToHex(dark.color("--brand"));
const BRAND_LIGHT = rgbToHex(light.color("--brand"));

// `--border` is white at 10% in dark; the PNGs have no compositing context, so
// flatten it over the band background exactly as the browser would.
const borderToken = dark.color("--border");
const RULE = rgbToHex(over(borderToken, borderToken.alpha, dark.color("--background")));

/* -------------------------------------------------------------------- mark */

const MARK_PATHS = BRAND_MARK_PATHS;
const MARK_STROKE = BRAND_MARK_STROKE_WIDTH;

/** The mark on the 24-unit grid, drawn at `size` px with `x`/`y` as its origin. */
function mark(x: number, y: number, size: number, color: string): string {
  const scale = size / 24;
  const paths = MARK_PATHS.map((d) => `<path d="${d}"/>`).join("");
  return `<g transform="translate(${x} ${y}) scale(${scale})" fill="none" stroke="${color}" stroke-width="${MARK_STROKE}" stroke-linecap="round" stroke-linejoin="round">${paths}</g>`;
}

/* ------------------------------------------------------------------ assets */

/**
 * The favicon stays vector and theme-aware: `currentColor` on a `:root` colour
 * the media query flips, so the mark reads on both a light and a dark browser
 * chrome from one file. Cropped to the mark's bounding box — at 16px every unit
 * of padding costs legibility, and the stroke is optically corrected up from
 * the 1.75 grid weight because a hairline disappears at 16px.
 */
function iconSvg(): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="1.5 1.75 21 21" width="32" height="32">
  <title>chaty</title>
  <style>
    :root { color: ${BRAND_LIGHT}; }
    @media (prefers-color-scheme: dark) { :root { color: ${BRAND_DARK}; } }
  </style>
  <g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
${MARK_PATHS.map((d) => `    <path d="${d}"/>`).join("\n")}
  </g>
</svg>
`;
}

/** iOS masks and rounds this itself, so it is full-bleed on the dark band. */
function appleIconSvg(): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="180" height="180" viewBox="0 0 180 180">
  <rect width="180" height="180" fill="${BG}"/>
  ${mark(38, 38, 104, BRAND_DARK)}
</svg>`;
}

/**
 * The link-preview card: the dark band (DESIGN.md §6), left-set, one accent.
 * Every claim on it is true — 1 credit = 1 reply, a human reply costs nothing,
 * and the guard stamp is the real one from `guards/checks.ts`.
 */
function ogSvg(): string {
  const headline = [
    "Customer-support AI that",
    "answers from your store —",
    "and never makes it up.",
  ];
  const facts =
    "1 credit = 1 reply\u2003·\u20030 credits when a human replies\u2003·\u2003chaty.ge";

  const lines = headline
    .map(
      (line, i) =>
        `<text x="72" y="${246 + i * 80}" font-family="Geist" font-size="64" letter-spacing="-1.9" fill="${FG}" stroke="${FG}" stroke-width="1.5" paint-order="stroke">${line}</text>`,
    )
    .join("\n  ");

  return `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630">
  <rect width="1200" height="630" fill="${BG}"/>

  ${mark(72, 62, 48, BRAND_DARK)}
  <text x="134" y="101" font-family="Geist" font-size="42" letter-spacing="-1.3" fill="${FG}" stroke="${FG}" stroke-width="1" paint-order="stroke">chaty</text>

  ${lines}

  <g transform="translate(72 466)">
    <rect x="0" y="0" width="512" height="56" rx="28" fill="none" stroke="${BRAND_DARK}" stroke-opacity="0.5"/>
    <path d="M22 28.5l5.5 5.5 11-12" fill="none" stroke="${BRAND_DARK}" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>
    <text x="52" y="36" font-family="Geist" font-size="23" letter-spacing="-0.3" fill="${BRAND_DARK}">price verified against catalog row</text>
  </g>

  <line x1="72" y1="558" x2="1128" y2="558" stroke="${RULE}"/>
  <text x="72" y="598" font-family="Geist" font-size="22" letter-spacing="-0.2" fill="${MUTED}">${facts}</text>
</svg>`;
}

/* --------------------------------------------------------------------- run */

useGeistOnly();
const sharp = (await import("sharp")).default;

async function png(svg: string, file: string): Promise<void> {
  const out = path.join(appDir, file);
  await sharp(Buffer.from(svg)).png({ compressionLevel: 9 }).toFile(out);
  console.log(`wrote ${path.relative(process.cwd(), out)}`);
}

fs.writeFileSync(path.join(appDir, "icon.svg"), iconSvg());
console.log(`wrote ${path.relative(process.cwd(), path.join(appDir, "icon.svg"))}`);
await png(appleIconSvg(), "apple-icon.png");
await png(ogSvg(), "opengraph-image.png");
