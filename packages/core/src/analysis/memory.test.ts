/**
 * Pure unit tests for the returning-customer memory helpers (SPEC §14.3) — no
 * DB, no model. Covers the toggle, the ≤150-token clamp, the deterministic fold,
 * and the model-reply parse/fallback.
 */
import { describe, expect, it } from "vitest";
import {
  MEMORY_MAX_CHARS,
  clampMemory,
  heuristicMemorySummary,
  isMemoryEnabled,
  parseMemoryResult,
  type MemorySummaryInput,
} from "./memory";

describe("isMemoryEnabled", () => {
  it("defaults ON when unset or settings missing", () => {
    expect(isMemoryEnabled(null)).toBe(true);
    expect(isMemoryEnabled(undefined)).toBe(true);
    expect(isMemoryEnabled({})).toBe(true);
    expect(isMemoryEnabled({ memory_enabled: true })).toBe(true);
  });

  it("is OFF only when explicitly false", () => {
    expect(isMemoryEnabled({ memory_enabled: false })).toBe(false);
    // A non-boolean value is not the explicit opt-out → stays on.
    expect(isMemoryEnabled({ memory_enabled: "no" })).toBe(true);
  });
});

describe("clampMemory", () => {
  it("collapses whitespace and leaves short text intact", () => {
    expect(clampMemory("  hello   world \n ")).toBe("hello world");
  });

  it("clamps to the ≤150-token budget with an ellipsis", () => {
    const long = "word ".repeat(400);
    const out = clampMemory(long);
    expect(out.length).toBeLessThanOrEqual(MEMORY_MAX_CHARS);
    expect(out.endsWith("…")).toBe(true);
  });
});

describe("heuristicMemorySummary", () => {
  const base: MemorySummaryInput = {
    priorSummary: null,
    name: null,
    messages: [
      { role: "user", content: "Do you deliver to Batumi?" },
      { role: "assistant", content: "Let me connect you with the team." },
    ],
    conversationSummary: "Delivery question.",
  };

  it("captures the latest customer question", () => {
    const out = heuristicMemorySummary(base);
    expect(out).toContain("Batumi");
    expect(out).toContain("Recently asked");
  });

  it("folds prior memory forward as 'Earlier: …' and prefixes a known name", () => {
    const out = heuristicMemorySummary({
      ...base,
      name: "Nino",
      priorSummary: "Interested in hiking boots, size 44.",
    });
    expect(out.startsWith("Nino.")).toBe(true);
    expect(out).toContain("Earlier: Interested in hiking boots");
  });
});

describe("parseMemoryResult", () => {
  it("strips code fences and clamps", () => {
    expect(parseMemoryResult("```\nReturning customer, likes boots.\n```", "fallback")).toBe(
      "Returning customer, likes boots.",
    );
  });

  it("falls back (clamped) on an empty reply", () => {
    expect(parseMemoryResult("   ", "the heuristic fold")).toBe("the heuristic fold");
  });
});
