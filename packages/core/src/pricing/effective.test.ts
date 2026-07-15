import { describe, expect, it } from "vitest";
import { effectiveUnitPrice, priceBounds } from "./effective";

const NOW = new Date("2026-07-14T12:00:00Z");
const v = (over: Partial<Parameters<typeof effectiveUnitPrice>[0]> = {}) => ({
  price: "100.00",
  salePrice: null,
  saleStartsAt: null,
  saleEndsAt: null,
  currency: "USD",
  ...over,
});

describe("effectiveUnitPrice — §2 boundary battery", () => {
  it("no sale, no tiers → base", () => {
    expect(effectiveUnitPrice(v(), [], 1, NOW)).toMatchObject({
      cents: 10000, money: "100.00", onSale: false, source: "base", saleEndsAt: null,
    });
  });

  it("sale window edges are INCLUSIVE on both ends", () => {
    const sale = v({ salePrice: "80.00", saleStartsAt: NOW, saleEndsAt: NOW });
    expect(effectiveUnitPrice(sale, [], 1, NOW)).toMatchObject({
      cents: 8000, onSale: true, source: "sale", saleEndsAt: NOW.toISOString(),
    });
    const after = new Date(NOW.getTime() + 1);
    expect(effectiveUnitPrice(sale, [], 1, after)).toMatchObject({
      cents: 10000, onSale: false, source: "base",
    });
  });

  it("open-ended windows: null start = already started, null end = never ends", () => {
    expect(
      effectiveUnitPrice(v({ salePrice: "70.00" }), [], 1, NOW),
    ).toMatchObject({ cents: 7000, source: "sale" });
  });

  it("tier boundaries: greatest min_qty <= qty; a qty-1 tier participates at EVERY qty", () => {
    const tiers = [
      { minQty: 1, unitPrice: "95.00", currency: "USD" },
      { minQty: 10, unitPrice: "60.00", currency: "USD" },
    ];
    expect(effectiveUnitPrice(v(), tiers, 1, NOW)!.cents).toBe(9500);
    expect(effectiveUnitPrice(v(), tiers, 9, NOW)!.cents).toBe(9500);
    expect(effectiveUnitPrice(v(), tiers, 10, NOW)!.cents).toBe(6000);
  });

  it("min() interplay: effective = min(base, active sale, tier) — customer-favorable", () => {
    const tiers = [{ minQty: 5, unitPrice: "75.00", currency: "USD" }];
    const sale = v({ salePrice: "80.00" });
    expect(effectiveUnitPrice(sale, tiers, 5, NOW)).toMatchObject({
      cents: 7500, source: "tier", onSale: true,
    });
    expect(effectiveUnitPrice(sale, tiers, 1, NOW)).toMatchObject({
      cents: 8000, source: "sale",
    });
  });

  it("currency belt: a tier in another currency is EXCLUDED from selection", () => {
    const tiers = [{ minQty: 1, unitPrice: "1.00", currency: "EUR" }];
    expect(effectiveUnitPrice(v(), tiers, 5, NOW)!.cents).toBe(10000);
  });

  it("fails closed on unparseable money", () => {
    expect(effectiveUnitPrice(v({ price: "not-money" }), [], 1, NOW)).toBeNull();
  });
});

describe("priceBounds — §2 lowest/highest-POSSIBLE, never effective-now", () => {
  it("a FUTURE-window and an EXPIRED-window sale both lower priceMin (window ignored entirely)", () => {
    const past = { ...v({ salePrice: "40.00", saleEndsAt: new Date("2020-01-01") }), active: true };
    const future = {
      ...v({ salePrice: "50.00", saleStartsAt: new Date("2030-01-01") }),
      active: true,
    };
    expect(priceBounds([past], [[]])).toEqual({ priceMin: "40.00", priceMax: "100.00" });
    expect(priceBounds([future], [[]])).toEqual({ priceMin: "50.00", priceMax: "100.00" });
  });

  it("lowest tier lowers priceMin; sales/tiers never raise priceMax; inactive variants ignored", () => {
    const a = { ...v(), active: true };
    const tiers = [[{ minQty: 50, unitPrice: "20.00", currency: "USD" }]] as const;
    expect(priceBounds([a], tiers)).toEqual({ priceMin: "20.00", priceMax: "100.00" });
    expect(priceBounds([{ ...v(), active: false }], [[]])).toEqual({
      priceMin: null, priceMax: null,
    });
  });
});
