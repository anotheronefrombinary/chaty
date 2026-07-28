import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Reads the design tokens straight out of `app/globals.css`, plus the
 * dependency-free `oklch()` → sRGB and WCAG-contrast maths needed to reason
 * about them (the CSS Color 4 reference conversion, so it agrees with the
 * browser to under 1/255).
 *
 * Everything lives in one module with no relative imports on purpose: it is
 * loaded both by vitest and by `node scripts/og/render.mts` under native type
 * stripping, where extensionless specifiers do not resolve.
 *
 * NODE-ONLY (it touches `fs`) and deliberately not imported by any component:
 * its consumers are the OG rasteriser (`scripts/og/render.mts`) and the
 * contrast gate (`contrast.test.ts`). Both must agree with what the browser
 * actually renders, so both read the stylesheet rather than restating hexes —
 * DESIGN.md §2's "single source of truth, one `--brand-hue` knob" only holds if
 * nothing downstream keeps its own copy of the palette.
 */

export type Rgb = { r: number; g: number; b: number };
export type Oklch = { l: number; c: number; h: number; alpha: number };

const clamp01 = (n: number) => (n < 0 ? 0 : n > 1 ? 1 : n);

/**
 * Parse an `oklch(L C H)` / `oklch(L C H / A)` declaration. `L` may be a
 * percentage, `A` a percentage or a 0–1 number, and any component may be a
 * `var(--name)` reference resolved through `vars`.
 */
export function parseOklch(
  value: string,
  vars: Record<string, number> = {},
): Oklch {
  const body = value.trim().replace(/^oklch\(/i, "").replace(/\)$/, "");
  const [colorPart, alphaPart] = body.split("/");
  const parts = colorPart!.trim().split(/\s+/).filter(Boolean);
  if (parts.length < 3) {
    throw new Error(`not an oklch() colour: ${value}`);
  }

  const num = (raw: string, percentBase: number): number => {
    const varMatch = /^var\(\s*(--[\w-]+)\s*\)$/.exec(raw);
    if (varMatch) {
      const resolved = vars[varMatch[1]!];
      if (resolved === undefined) {
        throw new Error(`unresolved custom property ${varMatch[1]} in ${value}`);
      }
      return resolved;
    }
    if (raw.endsWith("%")) return (Number(raw.slice(0, -1)) / 100) * percentBase;
    const n = Number(raw);
    if (Number.isNaN(n)) throw new Error(`bad component "${raw}" in ${value}`);
    return n;
  };

  return {
    l: num(parts[0]!, 1),
    c: num(parts[1]!, 0.4),
    h: num(parts[2]!, 360),
    alpha: alphaPart === undefined ? 1 : clamp01(num(alphaPart.trim(), 1)),
  };
}

/** OKLCH → sRGB, each channel 0–1, gamut-clipped. */
export function oklchToRgb({ l, c, h }: Pick<Oklch, "l" | "c" | "h">): Rgb {
  const hr = (h * Math.PI) / 180;
  const a = c * Math.cos(hr);
  const b = c * Math.sin(hr);

  const lms = [
    l + 0.3963377774 * a + 0.2158037573 * b,
    l - 0.1055613458 * a - 0.0638541728 * b,
    l - 0.0894841775 * a - 1.291485548 * b,
  ].map((n) => n ** 3) as [number, number, number];

  const linear = [
    +4.0767416621 * lms[0] - 3.3077115913 * lms[1] + 0.2309699292 * lms[2],
    -1.2684380046 * lms[0] + 2.6097574011 * lms[1] - 0.3413193965 * lms[2],
    -0.0041960863 * lms[0] - 0.7034186147 * lms[1] + 1.707614701 * lms[2],
  ];

  const encode = (u: number) => {
    const v = u <= 0.0031308 ? 12.92 * u : 1.055 * Math.abs(u) ** (1 / 2.4) - 0.055;
    return clamp01(v);
  };

  return { r: encode(linear[0]!), g: encode(linear[1]!), b: encode(linear[2]!) };
}

/** sRGB 0–1 → `#rrggbb`. */
export function rgbToHex({ r, g, b }: Rgb): string {
  const byte = (n: number) =>
    Math.round(clamp01(n) * 255)
      .toString(16)
      .padStart(2, "0");
  return `#${byte(r)}${byte(g)}${byte(b)}`;
}

/** Composite a translucent colour over an opaque backdrop (simple alpha-over). */
export function over(fg: Rgb, alpha: number, bg: Rgb): Rgb {
  return {
    r: fg.r * alpha + bg.r * (1 - alpha),
    g: fg.g * alpha + bg.g * (1 - alpha),
    b: fg.b * alpha + bg.b * (1 - alpha),
  };
}

/** WCAG 2.1 relative luminance. */
export function relativeLuminance({ r, g, b }: Rgb): number {
  const lin = (u: number) => (u <= 0.04045 ? u / 12.92 : ((u + 0.055) / 1.055) ** 2.4);
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

/** WCAG 2.1 contrast ratio (1–21) between two opaque colours. */
export function contrastRatio(a: Rgb, b: Rgb): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  const [hi, lo] = la >= lb ? [la, lb] : [lb, la];
  return (hi + 0.05) / (lo + 0.05);
}

const GLOBALS_CSS = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../app/globals.css",
);

export type ThemeName = "light" | "dark";

/** Every `--name: value;` declaration inside the first `selector { … }` block. */
function readBlock(css: string, selector: string): Record<string, string> {
  const start = css.indexOf(`${selector} {`);
  if (start === -1) throw new Error(`globals.css has no "${selector}" block`);
  const open = css.indexOf("{", start);
  let depth = 0;
  let end = open;
  for (let i = open; i < css.length; i++) {
    if (css[i] === "{") depth++;
    else if (css[i] === "}") {
      depth--;
      if (depth === 0) {
        end = i;
        break;
      }
    }
  }
  const body = css.slice(open + 1, end);
  const out: Record<string, string> = {};
  for (const line of body.split(";")) {
    const m = /(--[\w-]+)\s*:\s*([^;]+)/.exec(line);
    if (m) out[m[1]!] = m[2]!.replace(/\/\*[\s\S]*?\*\//g, "").trim();
  }
  return out;
}

export interface ThemeTokens {
  /** Raw declarations, e.g. `--brand` → `oklch(0.53 0.14 var(--brand-hue))`. */
  raw: Record<string, string>;
  /** `--brand-hue`, the one knob. */
  hue: number;
  /**
   * A token as sRGB. Alpha-carrying tokens (`--border` in dark) keep their
   * alpha so callers can composite them over a known backdrop.
   */
  color(name: string): Rgb & { alpha: number };
}

export function readThemeTokens(theme: ThemeName): ThemeTokens {
  const css = fs.readFileSync(GLOBALS_CSS, "utf8");
  const root = readBlock(css, ":root");
  const raw = theme === "light" ? root : { ...root, ...readBlock(css, ".dark") };
  const hue = Number(root["--brand-hue"]);
  if (!Number.isFinite(hue)) throw new Error("globals.css has no --brand-hue");

  return {
    raw,
    hue,
    color(name: string) {
      const value = raw[name];
      if (value === undefined) throw new Error(`no ${name} in the ${theme} theme`);
      if (!value.startsWith("oklch(")) {
        throw new Error(
          `${name} is "${value}" — only plain oklch() tokens are resolvable here`,
        );
      }
      const parsed = parseOklch(value, { "--brand-hue": hue });
      return { ...oklchToRgb(parsed), alpha: parsed.alpha };
    },
  };
}
