/**
 * Analysis prompt/parse tests (SPEC §11.4). Pure — no DB, no model.
 */
import { describe, expect, it } from "vitest";
import { ANALYSIS_SYSTEM, buildTranscript, parseAnalysisResult } from "./prompt";
import type { AnalysisFields } from "./types";

const FALLBACK: AnalysisFields = {
  summary: "fallback summary",
  intent: "other",
  sentiment: "neutral",
};

describe("buildTranscript", () => {
  it("renders role-prefixed lines", () => {
    const t = buildTranscript([
      { role: "user", content: "hi" },
      { role: "assistant", content: "hello" },
    ]);
    expect(t).toBe("Customer: hi\nAssistant: hello");
  });
});

describe("ANALYSIS_SYSTEM", () => {
  it("names the closed vocabularies and forbids inventing products", () => {
    expect(ANALYSIS_SYSTEM).toContain("product_inquiry");
    expect(ANALYSIS_SYSTEM).toContain("negative");
    expect(ANALYSIS_SYSTEM.toLowerCase()).toContain("do not invent");
  });
});

describe("parseAnalysisResult", () => {
  it("parses a clean JSON object", () => {
    const r = parseAnalysisResult(
      '{"summary":"Asked about delivery","intent":"delivery","sentiment":"positive"}',
      FALLBACK,
    );
    expect(r).toEqual({ summary: "Asked about delivery", intent: "delivery", sentiment: "positive" });
  });

  it("strips a ```json code fence", () => {
    const r = parseAnalysisResult(
      '```json\n{"summary":"x","intent":"pricing","sentiment":"neutral"}\n```',
      FALLBACK,
    );
    expect(r.intent).toBe("pricing");
  });

  it("falls back to the heuristic intent/sentiment when the label is unknown", () => {
    const r = parseAnalysisResult(
      '{"summary":"ok","intent":"buy_now","sentiment":"furious"}',
      { summary: "s", intent: "complaint", sentiment: "negative" },
    );
    expect(r.intent).toBe("complaint");
    expect(r.sentiment).toBe("negative");
    expect(r.summary).toBe("ok");
  });

  it("returns the fallback verbatim on unparseable text", () => {
    expect(parseAnalysisResult("not json at all", FALLBACK)).toEqual(FALLBACK);
  });

  it("uses the fallback summary when the model omits it", () => {
    const r = parseAnalysisResult('{"intent":"support","sentiment":"neutral"}', FALLBACK);
    expect(r.summary).toBe("fallback summary");
    expect(r.intent).toBe("support");
  });
});
