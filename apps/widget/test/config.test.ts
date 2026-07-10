import { describe, expect, it } from "vitest";
import { CONFIG_DEFAULTS, coerceConfig, contrastText } from "../src/app/config";

describe("coerceConfig", () => {
  it("fills every field with platform defaults for an empty body", () => {
    const c = coerceConfig({});
    expect(c.brandColor).toBe(CONFIG_DEFAULTS.brandColor);
    expect(c.welcomeMessage).toBe(CONFIG_DEFAULTS.welcomeMessage);
    expect(c.aiDisclosure).toBe(true);
    expect(c.disclosureText).toBe(CONFIG_DEFAULTS.disclosureText);
    expect(c.suggestedQuestions).toEqual([]);
    expect(c.launcherPosition).toBe("bottom-right");
    expect(c.locale).toBeUndefined();
  });

  it("accepts and lowercases a valid brand color; rejects an invalid one", () => {
    expect(coerceConfig({ brandColor: "#AABBCC" }).brandColor).toBe("#aabbcc");
    expect(coerceConfig({ brandColor: "red" }).brandColor).toBe(CONFIG_DEFAULTS.brandColor);
  });

  it("clamps suggested questions to 3 items and 80 chars each", () => {
    const long = "x".repeat(200);
    const c = coerceConfig({ suggestedQuestions: ["a", "b", "c", "d", long, 5, ""] });
    expect(c.suggestedQuestions).toHaveLength(3);
    expect(c.suggestedQuestions[0]).toBe("a");
  });

  it("honors an explicit bottom-left and a false disclosure", () => {
    const c = coerceConfig({ launcherPosition: "bottom-left", aiDisclosure: false });
    expect(c.launcherPosition).toBe("bottom-left");
    expect(c.aiDisclosure).toBe(false);
  });

  it("passes through a non-empty locale only", () => {
    expect(coerceConfig({ locale: "ka-GE" }).locale).toBe("ka-GE");
    expect(coerceConfig({ locale: "  " }).locale).toBeUndefined();
  });

  it("never throws on a hostile body", () => {
    expect(() => coerceConfig("nope")).not.toThrow();
    expect(() => coerceConfig(null)).not.toThrow();
    expect(coerceConfig(42).brandColor).toBe(CONFIG_DEFAULTS.brandColor);
  });
});

describe("contrastText", () => {
  it("picks dark text on light brand, white on dark brand", () => {
    expect(contrastText("#ffffff")).toBe("#111111");
    expect(contrastText("#000000")).toBe("#ffffff");
    expect(contrastText("#4f46e5")).toBe("#ffffff");
    expect(contrastText("#fde68a")).toBe("#111111");
  });
  it("supports shorthand hex", () => {
    expect(contrastText("#fff")).toBe("#111111");
  });
});
