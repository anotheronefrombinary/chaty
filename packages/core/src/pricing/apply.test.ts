import { describe, expect, it } from "vitest";
import {
  applyPromotions,
  percentDiscountCents,
  toBasisPoints,
  type EngineLine,
  type LoadedPromotion,
} from "./apply";

const NOW = new Date("2026-07-14T12:00:00Z");
const line = (over: Partial<EngineLine> & { index: number }): EngineLine => ({
  productId: `00000000-0000-4000-8000-00000000000${over.index}`,
  qty: 1,
  unitCents: 10000,
  currency: "USD",
  brandId: null,
  categoryIds: [],
  isExternal: false,
  ...over,
});
const promo = (over: Partial<LoadedPromotion> & { id: string; type: LoadedPromotion["type"] }): LoadedPromotion => ({
  name: `Promo ${over.id}`,
  code: null,
  config: {},
  appliesTo: { scope: "all" },
  ...over,
} as LoadedPromotion);

describe("percent math (§2d rounding — normative)", () => {
  it("bp = percent × 100; discount = floor((cents × bp + 5000)/10000)", () => {
    expect(toBasisPoints(10)).toBe(1000);
    expect(toBasisPoints(12.5)).toBe(1250);
    // 10% of 99.99 → 999.9 → half-up → 1000 cents
    expect(percentDiscountCents(9999, 1000)).toBe(1000);
    // 12.5% of 0.01 → 0.125 cents → half-up → 0
    expect(percentDiscountCents(1, 1250)).toBe(0);
    // exactly-half rounds UP: 10% of 5 cents = 0.5 → 1
    expect(percentDiscountCents(5, 1000)).toBe(1);
    // NORMATIVE large-value exactness — cents×bp exceeds 2^53 here, so bare
    // double arithmetic loses precision; the BigInt path stays bit-exact.
    expect(percentDiscountCents(999_999_999_999, 10000)).toBe(999_999_999_999); // 100% of MAX_CENTS
    // floor((999999999999 × 9999 + 5000) / 10000) = floor(9998999999995001/10000)
    expect(percentDiscountCents(999_999_999_999, 9999)).toBe(999_899_999_999);
    // out-of-domain input fails closed (matches money.ts RangeError discipline)
    expect(() => percentDiscountCents(2 ** 53, 100)).toThrow(RangeError);
  });

  it("id tie-break uses codepoint order, not localeCompare (uppercase < lowercase by codepoint)", () => {
    // 'A' (0x41) < 'a' (0x61) by codepoint; some ICU collations weigh them equal —
    // a regression to localeCompare would pick the wrong 'single best' winner.
    const lines = [line({ index: 0, unitCents: 10000 })];
    const promos = [
      promo({ id: "aaaaaaaa-0000-4000-8000-00000000000a", type: "percent_off", config: { percent: 10 } }),
      promo({ id: "AAAAAAAA-0000-4000-8000-00000000000a", type: "percent_off", config: { percent: 10 } }),
    ];
    const res = applyPromotions(lines, promos, { now: NOW });
    // equal 1000c discounts → codepoint-smallest id wins: 'A…' < 'a…'
    expect(res.adjustments[0]!.promotionId).toBe("AAAAAAAA-0000-4000-8000-00000000000a");
  });
});

describe("step 2 — single best product-scoped promo per line, no stacking", () => {
  it("largest discount wins; equal cents ties break to the smallest promotion id", () => {
    const lines = [line({ index: 0, unitCents: 10000 })];
    const promos = [
      promo({ id: "bbbbbbbb-0000-4000-8000-000000000002", type: "percent_off", config: { percent: 10 } }),
      promo({ id: "aaaaaaaa-0000-4000-8000-000000000001", type: "amount_off", config: { amount: "10.00", currency: "USD" } }),
    ];
    const res = applyPromotions(lines, promos, { now: NOW });
    expect(res.adjustments).toHaveLength(1);
    // equal 1000c discounts → lexicographically smallest id (aaaa…) itemized
    expect(res.adjustments[0]!.promotionId).toBe("aaaaaaaa-0000-4000-8000-000000000001");
    expect(res.adjustments[0]!.amount).toBe("10.00");
    expect(res.totalCents).toBe(9000);
  });
});

describe("step 3 — bxgy iteration (§2c, disjoint unit roles)", () => {
  const b1g1 = promo({
    id: "cccccccc-0000-4000-8000-000000000003",
    type: "bxgy",
    config: {
      buyQty: 2, buyScope: { scope: "all" },
      getQty: 1, getScope: { scope: "all" }, getPercent: 100,
    },
  });

  it("NORMATIVE B1G1 example: buy 2 / get 1 with EXACTLY 2 qualifying units → NO discount, bxgy_eligible emitted", () => {
    const res = applyPromotions([line({ index: 0, qty: 2 })], [b1g1], { now: NOW });
    expect(res.adjustments).toEqual([]);
    expect(res.flags).toContain("bxgy_eligible");
    expect(res.totalCents).toBe(20000);
  });

  it("3 units → buy-set takes the two HIGHEST-priced, the CHEAPEST remaining unit is discounted", () => {
    const res = applyPromotions(
      [
        line({ index: 0, qty: 1, unitCents: 10000 }),
        line({ index: 1, qty: 1, unitCents: 20000 }),
        line({ index: 2, qty: 1, unitCents: 5000 }),
      ],
      [b1g1],
      { now: NOW },
    );
    expect(res.adjustments).toHaveLength(1);
    expect(res.adjustments[0]!.amount).toBe("50.00"); // the 5000c unit, 100% off
    expect(res.adjustments[0]!.lines).toEqual([2]);
    expect(res.totalCents).toBe(30000);
  });

  it("iterates: 6 units → two full buy-get rounds; consumed units leave the pool", () => {
    const res = applyPromotions([line({ index: 0, qty: 6, unitCents: 1000 })], [b1g1], {
      now: NOW,
    });
    // 6 units: (2 buy + 1 get) × 2 → 2 units discounted
    expect(res.adjustments[0]!.amount).toBe("20.00");
    expect(res.totalCents).toBe(4000);
  });

  it("never auto-adds absent get-items: get-scope product not in order → bxgy_eligible only", () => {
    const scoped = promo({
      id: "dddddddd-0000-4000-8000-000000000004",
      type: "bxgy",
      config: {
        buyQty: 1, buyScope: { scope: "all" },
        getQty: 1,
        getScope: { scope: "products", ids: ["99999999-0000-4000-8000-000000000099"] },
        getPercent: 50,
      },
    });
    const res = applyPromotions([line({ index: 0, qty: 1 })], [scoped], { now: NOW });
    expect(res.adjustments).toEqual([]);
    expect(res.flags).toContain("bxgy_eligible");
  });
});

describe("steps 4-6 — cart promos, free_shipping, coupons, currency", () => {
  it("cart promo applies on the POST-line-discount subtotal; single best; min_subtotal gate", () => {
    const promos = [
      promo({ id: "eeeeeeee-0000-4000-8000-000000000005", type: "percent_off", config: { percent: 50 } }),
      promo({
        id: "ffffffff-0000-4000-8000-000000000006",
        type: "cart_amount",
        config: { amount: "20.00", currency: "USD", minSubtotal: "60.00" },
      }),
    ];
    // 100.00 line → 50% line discount → subtotal 50.00 < 60.00 → cart promo gated off
    const gated = applyPromotions([line({ index: 0 })], promos, { now: NOW });
    expect(gated.adjustments).toHaveLength(1);
    // 200.00 → line 100.00 → subtotal 100 ≥ 60 → both apply → 80.00
    const both = applyPromotions([line({ index: 0, qty: 2 })], promos, { now: NOW });
    expect(both.totalCents).toBe(8000);
  });

  it("free_shipping: 0.00 adjustment + flag + ENGLISH-TEMPLATED evidence segment; no fee arithmetic", () => {
    const fs = promo({
      id: "11111111-0000-4000-8000-000000000007",
      type: "free_shipping",
      name: "მიწოდება უფასოდ", // non-Latin name — the template must still say "free shipping:"
    });
    const res = applyPromotions([line({ index: 0 })], [fs], { now: NOW });
    expect(res.flags).toContain("free_shipping");
    expect(res.adjustments).toContainEqual({
      promotionId: fs.id, name: "მიწოდება უფასოდ", type: "free_shipping",
      amount: "0.00", lines: [0],
    });
    expect(res.evidence).toContain("free shipping: მიწოდება უფასოდ");
    expect(res.totalCents).toBe(10000); // contributes nothing to the total
  });

  it("code-bearing promos apply ONLY on a case-insensitive coupon match; invalid → coupon_invalid flag, never a throw", () => {
    const coded = promo({
      id: "22222222-0000-4000-8000-000000000008",
      type: "percent_off", config: { percent: 10 }, code: "SAVE10",
    });
    expect(applyPromotions([line({ index: 0 })], [coded], { now: NOW }).adjustments).toEqual([]);
    expect(
      applyPromotions([line({ index: 0 })], [coded], { couponCode: "save10", now: NOW }).totalCents,
    ).toBe(9000);
    const bad = applyPromotions([line({ index: 0 })], [coded], { couponCode: "NOPE", now: NOW });
    expect(bad.flags).toContain("coupon_invalid");
    expect(bad.adjustments).toEqual([]);
  });

  it("cross-currency money promo → skipped with promo_currency_mismatch (never cross-currency arithmetic)", () => {
    const eur = promo({
      id: "33333333-0000-4000-8000-000000000009",
      type: "amount_off", config: { amount: "5.00", currency: "EUR" },
    });
    const res = applyPromotions([line({ index: 0 })], [eur], { now: NOW });
    expect(res.flags).toContain("promo_currency_mismatch");
    expect(res.adjustments).toEqual([]);
  });

  it("scope matching: categories = ANY link (pre-expanded ids); external products excluded from scope:'all'", () => {
    const cat = promo({
      id: "44444444-0000-4000-8000-00000000000a",
      type: "percent_off", config: { percent: 10 },
      appliesTo: { scope: "categories", ids: ["cat-1", "cat-1-child"] },
    });
    const inCat = line({ index: 0, categoryIds: ["cat-1-child"] });
    const outCat = line({ index: 1, categoryIds: ["other"] });
    const res = applyPromotions([inCat, outCat], [cat], { now: NOW });
    expect(res.adjustments[0]!.lines).toEqual([0]);

    const all = promo({ id: "55555555-0000-4000-8000-00000000000b", type: "percent_off", config: { percent: 10 } });
    const ext = line({ index: 0, isExternal: true });
    expect(applyPromotions([ext], [all], { now: NOW }).adjustments).toEqual([]);
  });
});

describe("determinism property (§8 — CI gate)", () => {
  it("shuffled promo AND line input order yields byte-identical {lines, adjustments, flags, evidence, totalCents}", () => {
    const lines = [
      line({ index: 0, qty: 3, unitCents: 1999 }),
      line({ index: 1, qty: 1, unitCents: 15050, categoryIds: ["cat-1"] }),
      line({ index: 2, qty: 2, unitCents: 700, brandId: "brand-1" }),
    ];
    const promos: LoadedPromotion[] = [
      promo({ id: "aaaaaaa1-0000-4000-8000-000000000001", type: "percent_off", config: { percent: 12.5 } }),
      promo({ id: "aaaaaaa2-0000-4000-8000-000000000002", type: "amount_off", config: { amount: "2.50", currency: "USD" } }),
      promo({
        id: "aaaaaaa3-0000-4000-8000-000000000003",
        type: "bxgy",
        config: { buyQty: 2, buyScope: { scope: "all" }, getQty: 1, getScope: { scope: "all" }, getPercent: 100 },
      }),
      promo({ id: "aaaaaaa4-0000-4000-8000-000000000004", type: "cart_percent", config: { percent: 5 } }),
      promo({ id: "aaaaaaa5-0000-4000-8000-000000000005", type: "free_shipping" }),
    ];
    const baseline = JSON.stringify(applyPromotions(lines, promos, { now: NOW }));
    // 20 deterministic pseudo-shuffles of BOTH arrays.
    let seed = 42;
    const rand = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
    for (let round = 0; round < 20; round++) {
      const shuffledPromos = [...promos].sort(() => rand() - 0.5);
      const shuffledLines = [...lines].sort(() => rand() - 0.5);
      expect(JSON.stringify(applyPromotions(shuffledLines, shuffledPromos, { now: NOW }))).toBe(
        baseline,
      );
    }
  });
});
