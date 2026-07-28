/**
 * The chaty mark, as pure geometry.
 *
 * Kept in a framework-free module because it has two consumers that cannot
 * share a React component: `components/marketing/chrome/wordmark.tsx` (inline
 * SVG, inherits `currentColor`) and `scripts/og/render.mts` (writes
 * `app/icon.svg` and rasterises the PNG assets through sharp). One definition,
 * so the favicon, the touch icon, the OG card and the header lockup can never
 * drift apart.
 *
 * Strokes only — no fills, no shadow (DESIGN.md §4). The mark reads as an
 * answer bubble whose lines resolve into a check: the product's whole claim in
 * 24×24.
 */
export const BRAND_MARK_SIZE = 24;

/** Stroke width on the 24×24 grid. Scale proportionally at other sizes. */
export const BRAND_MARK_STROKE_WIDTH = 1.75;

export const BRAND_MARK_PATHS: readonly string[] = [
  // Rounded speech-bubble body (r = 3.25), as a path so the geometry is one
  // primitive type everywhere — librsvg and React render it identically.
  "M6.5 4h11a3.25 3.25 0 0 1 3.25 3.25v6.5A3.25 3.25 0 0 1 17.5 17h-11a3.25 3.25 0 0 1-3.25-3.25v-6.5A3.25 3.25 0 0 1 6.5 4Z",
  // The tail.
  "M8.75 17v3.05a.6.6 0 0 0 .97.47L13.9 17",
  // Two lines of an answer…
  "M7.5 9h6.25",
  "M7.5 12.25h3.5",
  // …the second of which resolves into a check.
  "M13.4 12.4l1.35 1.35 2.75-3",
];
