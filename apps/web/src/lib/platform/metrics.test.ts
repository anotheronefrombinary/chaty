/**
 * Pure metric-policy tests (SPEC §14.7) — no DB. Pins the margin/churn/anomaly
 * math the console renders so a query refactor can't silently change a flag.
 */
import { describe, expect, it } from "vitest";
import {
  ANOMALY_MULTIPLIER,
  CHURN_MIN_REPLIES_14D,
  computeMargin,
  estimateRevenueUsd,
  isAnomalous,
  isChurnRisk,
  USD_PER_CREDIT,
} from "./metrics";

describe("revenue + margin", () => {
  it("values purchased credits at the retail rate", () => {
    expect(USD_PER_CREDIT).toBeGreaterThan(0);
    expect(estimateRevenueUsd(1000)).toBeCloseTo(1000 * USD_PER_CREDIT, 10);
    expect(estimateRevenueUsd(0)).toBe(0);
  });

  it("margin is revenue minus cost (can go negative)", () => {
    expect(computeMargin(100, 30)).toBe(70);
    expect(computeMargin(10, 25)).toBe(-15);
  });
});

describe("churn flag", () => {
  it("flags a downward slope with enough volume", () => {
    expect(isChurnRisk(-2, CHURN_MIN_REPLIES_14D)).toBe(true);
  });
  it("does not flag low-volume tenants even if trending down", () => {
    expect(isChurnRisk(-5, 3)).toBe(false);
  });
  it("does not flag flat / rising usage", () => {
    expect(isChurnRisk(0.2, 100)).toBe(false);
    expect(isChurnRisk(null, 100)).toBe(false);
  });
});

describe("anomaly detection (§14.7 5× rule)", () => {
  it("flags today's cost above the multiplier × trailing mean", () => {
    expect(isAnomalous(6, 1)).toBe(true); // 6 > 5×1
    expect(isAnomalous(ANOMALY_MULTIPLIER + 0.01, 1)).toBe(true);
  });
  it("does not flag within the multiplier", () => {
    expect(isAnomalous(5, 1)).toBe(false); // exactly 5×, not >
    expect(isAnomalous(4, 1)).toBe(false);
  });
  it("never flags without a positive baseline", () => {
    expect(isAnomalous(100, 0)).toBe(false);
    expect(isAnomalous(100, null)).toBe(false);
  });
});
