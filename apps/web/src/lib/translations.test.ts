import { describe, expect, it } from "vitest";
import {
  groupTranslations,
  LOCALE_RE,
  readTenantLocales,
  type TranslationRow,
} from "./translations";

const row = (locale: string, field: "name" | "description", text: string, source: "machine" | "manual" = "machine"): TranslationRow => ({
  locale,
  field,
  text,
  source,
  updatedAt: "2026-07-14T00:00:00.000Z",
});

describe("groupTranslations", () => {
  it("groups rows per enabled locale, keeping locales with no rows", () => {
    const grouped = groupTranslations(
      [row("ka", "name", "ფეხსაცმელი"), row("ka", "description", "ტყავის"), row("ru", "name", "Ботинки", "manual")],
      ["ka", "ru", "de"],
    );
    expect([...grouped.keys()]).toEqual(["ka", "ru", "de"]);
    expect(grouped.get("ka")!.name!.text).toBe("ფეხსაცმელი");
    expect(grouped.get("ru")!.name!.source).toBe("manual");
    expect(grouped.get("de")).toEqual({});
  });
  it("ignores rows for locales not enabled", () => {
    const grouped = groupTranslations([row("fr", "name", "x")], ["ka"]);
    expect(grouped.get("ka")).toEqual({});
    expect(grouped.has("fr")).toBe(false);
  });
});

describe("readTenantLocales / LOCALE_RE", () => {
  it("reads a valid locales array from settings, dropping junk", () => {
    expect(
      readTenantLocales({ locales: ["ka", "ru-RU", 5, "TOOLONGLOCALE!!", "de"] }),
    ).toEqual(["ka", "ru-ru", "de"]);
    expect(readTenantLocales({})).toEqual([]);
    expect(readTenantLocales(undefined)).toEqual([]);
  });
  it("LOCALE_RE matches BCP-47-ish lowercase 2-8 tags", () => {
    expect(LOCALE_RE.test("ka")).toBe(true);
    expect(LOCALE_RE.test("pt-br")).toBe(true);
    expect(LOCALE_RE.test("x")).toBe(false);
  });
});
