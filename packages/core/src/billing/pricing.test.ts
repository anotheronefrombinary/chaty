/**
 * Per-reply cost estimate (SPEC §5.4/§14.7). Pure — pins the price table and the
 * integer-µ$ math that the reply path writes into messages.cost_usd. A regression
 * here would silently re-empty the anomaly alarm's live day and the p95 sample.
 */
import { describe, expect, it } from "vitest";
import {
  DEFAULT_PRICED_MODEL,
  MODEL_PRICES,
  estimateReplyCostUsd,
  priceForModel,
} from "./pricing";

describe("priceForModel", () => {
  it("resolves the exact allowlisted ids (case-insensitive)", () => {
    expect(priceForModel("gpt-4o-mini")).toBe(MODEL_PRICES["gpt-4o-mini"]);
    expect(priceForModel("GPT-4O-MINI")).toBe(MODEL_PRICES["gpt-4o-mini"]);
    expect(priceForModel("gpt-4o")).toBe(MODEL_PRICES["gpt-4o"]);
  });

  it("prefers the more specific mini family over gpt-4o", () => {
    // "gpt-4o-mini" contains "gpt-4o" — must not mis-price as the pricier gpt-4o.
    expect(priceForModel("openai/gpt-4o-mini")).toBe(MODEL_PRICES["gpt-4o-mini"]);
    expect(priceForModel("openai/gpt-4o")).toBe(MODEL_PRICES["gpt-4o"]);
  });

  it("falls back to the default model price for an unknown id", () => {
    expect(priceForModel("llama-3-70b")).toBe(MODEL_PRICES[DEFAULT_PRICED_MODEL]);
    expect(priceForModel(null)).toBe(MODEL_PRICES[DEFAULT_PRICED_MODEL]);
    expect(priceForModel(undefined)).toBe(MODEL_PRICES[DEFAULT_PRICED_MODEL]);
  });
});

describe("estimateReplyCostUsd", () => {
  it("prices gpt-4o-mini input/output at list rate (numeric(10,6) string)", () => {
    // 1k input × $0.15/1M = $0.00015 ; 1k output × $0.60/1M = $0.0006
    expect(estimateReplyCostUsd("gpt-4o-mini", { inputTokens: 1000, outputTokens: 0 })).toBe("0.000150");
    expect(estimateReplyCostUsd("gpt-4o-mini", { inputTokens: 0, outputTokens: 1000 })).toBe("0.000600");
    // combined
    expect(estimateReplyCostUsd("gpt-4o-mini", { inputTokens: 1000, outputTokens: 1000 })).toBe("0.000750");
  });

  it("prices gpt-4o at its (higher) list rate", () => {
    // 1M input × $2.50/1M + 1M output × $10/1M = $12.50
    expect(estimateReplyCostUsd("gpt-4o", { inputTokens: 1_000_000, outputTokens: 1_000_000 })).toBe(
      "12.500000",
    );
  });

  it("estimates unknown models at the default-model price", () => {
    expect(estimateReplyCostUsd("mystery-model", { inputTokens: 1000, outputTokens: 0 })).toBe("0.000150");
  });

  it("returns null when the model reported no usage (row stays unpriced)", () => {
    expect(estimateReplyCostUsd("gpt-4o-mini", {})).toBeNull();
    expect(estimateReplyCostUsd("gpt-4o-mini", { inputTokens: undefined, outputTokens: undefined })).toBeNull();
    // a partial/zero usage signal still prices (0 is a real cost, not "unpriced")
    expect(estimateReplyCostUsd("gpt-4o-mini", { inputTokens: 0, outputTokens: 0 })).toBe("0.000000");
  });

  it("always emits exactly six decimal places (numeric(10,6))", () => {
    const s = estimateReplyCostUsd("gpt-4o", { inputTokens: 137, outputTokens: 421 });
    expect(s).toMatch(/^\d+\.\d{6}$/);
  });
});
