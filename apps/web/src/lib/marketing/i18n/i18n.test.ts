import { describe, expect, it } from "vitest";

import en from "./en";
import ka from "./ka";
import {
  ALL_DICTIONARIES,
  DEFAULT_LOCALE,
  ENABLED_LOCALES,
  KA_ENABLED,
  getDictionary,
} from "./index";
import { LOCALES, type Locale } from "./types";

/**
 * The translation contract. `ka.ts` is annotated `const ka: Dictionary`, so a
 * MISSING key is already a compile error — these tests cover what the type
 * system cannot see: extra keys, blank values, and (once Georgian ships)
 * strings that were never actually translated.
 */

/** Every leaf path in a dictionary, e.g. "header.logIn". */
function leafPaths(value: unknown, prefix = ""): string[] {
  if (typeof value !== "object" || value === null) return [prefix];
  return Object.entries(value as Record<string, unknown>)
    .flatMap(([key, child]) =>
      leafPaths(child, prefix === "" ? key : `${prefix}.${key}`),
    )
    .sort();
}

function leafAt(dict: unknown, path: string): unknown {
  return path
    .split(".")
    .reduce<unknown>(
      (node, key) => (node as Record<string, unknown> | undefined)?.[key],
      dict,
    );
}

describe("marketing dictionaries", () => {
  it("have identical key sets in every locale", () => {
    const reference = leafPaths(en);
    expect(reference.length).toBeGreaterThan(0);
    for (const locale of LOCALES) {
      expect(leafPaths(ALL_DICTIONARIES[locale]), locale).toEqual(reference);
    }
  });

  it("contain no empty or whitespace-only strings", () => {
    for (const locale of LOCALES) {
      const dict = ALL_DICTIONARIES[locale];
      for (const path of leafPaths(dict)) {
        const value = leafAt(dict, path);
        expect(typeof value, `${locale}.${path}`).toBe("string");
        expect(String(value).trim(), `${locale}.${path}`).not.toBe("");
      }
    }
  });

  it("never place a number in a dictionary (prices come from PLANS)", () => {
    for (const locale of LOCALES) {
      const dict = ALL_DICTIONARIES[locale];
      for (const path of leafPaths(dict)) {
        const value = leafAt(dict, path);
        // "404" is the one legitimate literal — it is a status code, not a
        // price, a credit count or a plan limit.
        if (path === "notFound.code") continue;
        expect(String(value), `${locale}.${path}`).not.toMatch(/\d/);
      }
    }
  });

  it("serves English only while KA_ENABLED is false", () => {
    expect(ENABLED_LOCALES).toContain(DEFAULT_LOCALE);
    expect(ENABLED_LOCALES.includes("ka" as Locale)).toBe(KA_ENABLED);
  });

  it("resolves a dictionary for every enabled locale", () => {
    for (const locale of ENABLED_LOCALES) {
      expect(getDictionary(locale)).toBeTruthy();
    }
  });

  // Georgian is drafted but unpublished; this guard arms itself the moment
  // KA_ENABLED flips, so an untranslated string can never ship with it.
  it.skipIf(!KA_ENABLED)("has no Georgian string left identical to English", () => {
    for (const path of leafPaths(en)) {
      expect(leafAt(ka, path), path).not.toBe(leafAt(en, path));
    }
  });
});
