import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { contrastRatio, over, readThemeTokens, type ThemeName } from "./tokens";

/**
 * The parts of `docs/design/DESIGN.md` a reviewer would otherwise have to
 * re-check by eye on every change, turned into a gate.
 *
 *   §4  FLAT — no box-shadows anywhere on the marketing surface. The focus
 *       *ring* is the sanctioned exception, and it is emitted by the shared
 *       `ui/` primitives, never by a class in this tree.
 *   §2  ONE knob — text on `--brand` is `--brand-foreground`, nothing else.
 *   AA  Body text clears 4.5:1 in light, in dark, and inside the forced-dark
 *       marketing bands (which are the dark tokens re-scoped by a `.dark`
 *       class, so the dark column below covers them exactly).
 *
 * All of it reads the real files — globals.css for the palette, the marketing
 * sources for the class names — so it cannot drift from what ships.
 */

const srcDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const MARKETING_TREES = [
  path.join(srcDir, "components/marketing"),
  path.join(srcDir, "app/(marketing)"),
];

function sourceFiles(dir: string): string[] {
  return fs
    .readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((e) => e.isFile() && /\.tsx?$/.test(e.name))
    .map((e) => path.join(e.parentPath, e.name));
}

const files = MARKETING_TREES.flatMap(sourceFiles);

describe("DESIGN.md §4 — flat: no shadows on the marketing surface", () => {
  it("has files to check", () => {
    expect(files.length).toBeGreaterThan(20);
  });

  it("emits no shadow utility anywhere in the marketing tree", () => {
    const offenders = files.flatMap((file) =>
      fs
        .readFileSync(file, "utf8")
        .split("\n")
        .map((line, i) => ({ file: path.relative(srcDir, file), line: i + 1, text: line }))
        .filter((row) => row.text.includes("shadow-")),
    );
    // Depth is a 1px border plus a surface-tone step. If this ever fails, the
    // fix is a border and a surface, never a shadow.
    expect(offenders).toEqual([]);
  });
});

describe("DESIGN.md §2 — text on --brand is --brand-foreground", () => {
  /** Colour-bearing `text-*` utilities (sizes like `text-sm` are irrelevant). */
  const TEXT_COLOR =
    /^text-(foreground|background|card-foreground|muted-foreground|primary|primary-foreground|secondary-foreground|popover-foreground|white|black|brand)$/;

  it("never pairs a filled brand surface with another text colour", () => {
    const offenders: string[] = [];
    for (const file of files) {
      const source = fs.readFileSync(file, "utf8");
      for (const match of source.matchAll(/className=(?:"([^"]*)"|\{`([^`]*)`\})/g)) {
        const classes = (match[1] ?? match[2] ?? "").split(/\s+/);
        if (!classes.includes("bg-brand")) continue;
        const wrong = classes.filter((c) => TEXT_COLOR.test(c));
        if (wrong.length > 0) {
          offenders.push(`${path.relative(srcDir, file)}: ${wrong.join(" ")}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});

describe("contrast — body text clears WCAG AA (4.5:1)", () => {
  /** Text/surface pairs the marketing bands actually put on screen. */
  const PAIRS: [fg: string, bg: string][] = [
    ["--foreground", "--background"],
    ["--foreground", "--card"],
    ["--card-foreground", "--card"],
    ["--popover-foreground", "--popover"],
    ["--muted-foreground", "--background"],
    ["--muted-foreground", "--card"],
    ["--muted-foreground", "--muted"],
    ["--muted-foreground", "--secondary"],
    ["--secondary-foreground", "--secondary"],
    ["--primary-foreground", "--primary"],
    // Brand as a link/eyebrow colour, and as a filled button.
    ["--brand", "--background"],
    ["--brand", "--card"],
    ["--brand-foreground", "--brand"],
  ];

  for (const theme of ["light", "dark"] as ThemeName[]) {
    describe(theme, () => {
      const tokens = readThemeTokens(theme);

      for (const [fg, bg] of PAIRS) {
        it(`${fg} on ${bg}`, () => {
          const surface = tokens.color(bg);
          const opaque =
            surface.alpha < 1
              ? over(surface, surface.alpha, tokens.color("--background"))
              : surface;
          expect(contrastRatio(tokens.color(fg), opaque)).toBeGreaterThanOrEqual(4.5);
        });
      }

      // The hero console tints its evidence rail (`bg-background/40`) and the
      // comparison table its group rows (`bg-muted/40`) over `--card`. Those
      // composites carry muted body text, so they are checked as rendered.
      for (const tint of ["--background", "--muted"] as const) {
        it(`--muted-foreground on ${tint}/40 over --card`, () => {
          const surface = over(tokens.color(tint), 0.4, tokens.color("--card"));
          expect(
            contrastRatio(tokens.color("--muted-foreground"), surface),
          ).toBeGreaterThanOrEqual(4.5);
        });
      }
    });
  }
});
