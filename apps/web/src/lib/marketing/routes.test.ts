import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { ENABLED_LOCALES, KA_ENABLED } from "./i18n";
import en from "./i18n/en";
import {
  KA_PREFIX,
  MARKETING_ROUTES,
  localePath,
  navRoutes,
  pageFileFor,
} from "./routes";

/**
 * Route-parity guard — the same idea as the isolation suite's route-inventory
 * guards, applied to the public tree: the manifest and the filesystem must
 * agree in BOTH directions.
 *
 * Forward: every manifest entry has a `page.tsx` for every enabled locale (a
 * nav link, a sitemap URL or a canonical tag pointing at a 404 is a real bug
 * that no typecheck catches once a path is computed).
 *
 * Reverse: every `page.tsx` under `app/(marketing)` is in the manifest — a page
 * nobody links, nobody indexes and nobody translates is exactly how the two
 * locale trees silently drift apart.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const MARKETING_APP_DIR = path.resolve(here, "../../app/(marketing)");

/** Every page.tsx under app/(marketing), as a URL path. */
function pagePathsOnDisk(dir: string, prefix = ""): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      // Route groups "(name)" and private folders "_name" contribute no URL
      // segment.
      const segment =
        entry.name.startsWith("(") || entry.name.startsWith("_")
          ? prefix
          : `${prefix}/${entry.name}`;
      out.push(...pagePathsOnDisk(path.join(dir, entry.name), segment));
    } else if (entry.name === "page.tsx") {
      out.push(prefix === "" ? "/" : prefix);
    }
  }
  return out;
}

describe("marketing routes manifest", () => {
  it("has a page.tsx for every entry × enabled locale", () => {
    for (const route of MARKETING_ROUTES) {
      for (const locale of ENABLED_LOCALES) {
        const file = path.join(MARKETING_APP_DIR, pageFileFor(route, locale));
        expect(fs.existsSync(file), `${route.key} (${locale}) → ${file}`).toBe(
          true,
        );
      }
    }
  });

  it("has a manifest entry for every page.tsx on disk", () => {
    const onDisk = pagePathsOnDisk(MARKETING_APP_DIR).sort();
    const expected = ENABLED_LOCALES.flatMap((locale) =>
      MARKETING_ROUTES.map((route) => localePath(route, locale)),
    ).sort();
    expect(onDisk).toEqual(expected);
  });

  it("ships no Georgian pages while KA_ENABLED is false", () => {
    const kaPages = pagePathsOnDisk(MARKETING_APP_DIR).filter((p) =>
      p.startsWith(KA_PREFIX),
    );
    if (!KA_ENABLED) expect(kaPages).toEqual([]);
  });

  it("keys every route to a nav label the dictionary provides", () => {
    for (const route of MARKETING_ROUTES) {
      expect(en.routes[route.key], route.key).toBeTruthy();
    }
  });

  it("has unique keys and paths, and a homepage", () => {
    const keys = MARKETING_ROUTES.map((r) => r.key);
    const paths = MARKETING_ROUTES.map((r) => r.path);
    expect(new Set(keys).size).toBe(keys.length);
    expect(new Set(paths).size).toBe(paths.length);
    expect(paths).toContain("/");
  });

  it("prefixes Georgian paths and leaves English canonical", () => {
    for (const route of MARKETING_ROUTES) {
      expect(localePath(route, "en")).toBe(route.path);
      const kaPath = localePath(route, "ka");
      expect(kaPath.startsWith(KA_PREFIX)).toBe(true);
      // Never `/ka/` with a trailing slash for the homepage.
      expect(kaPath).not.toMatch(/\/$/);
    }
  });

  it("only exposes manifest entries in the nav", () => {
    for (const route of navRoutes()) {
      expect(MARKETING_ROUTES).toContain(route);
    }
  });
});
