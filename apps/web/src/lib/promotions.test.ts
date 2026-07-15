import { describe, expect, it } from "vitest";
import {
  appliesToNothing,
  promoSummary,
  promoWindowStatus,
  type Promotion,
} from "./promotions";

describe("promoSummary", () => {
  it("renders every engine type", () => {
    expect(promoSummary("percent_off", { percent: 20 })).toBe("20% off");
    expect(promoSummary("amount_off", { amount: "5.00", currency: "GEL" })).toBe(
      "5.00 GEL off each",
    );
    expect(
      promoSummary("bxgy", {
        buyQty: 2,
        buyScope: { scope: "all" },
        getQty: 1,
        getScope: { scope: "all" },
        getPercent: 100,
      }),
    ).toBe("Buy 2, get 1 at 100% off");
    expect(promoSummary("cart_percent", { percent: 10 })).toBe("10% off the cart");
    expect(
      promoSummary("cart_percent", { percent: 10, minSubtotal: "100.00", currency: "GEL" }),
    ).toBe("10% off the cart over 100.00 GEL");
    expect(
      promoSummary("cart_amount", { amount: "15.00", currency: "GEL" }),
    ).toBe("15.00 GEL off the cart");
    expect(promoSummary("free_shipping", {})).toBe("Free shipping");
  });
});

describe("promoWindowStatus", () => {
  const now = new Date("2026-07-14T12:00:00Z");
  it("classifies windows", () => {
    expect(promoWindowStatus(null, null, now)).toBe("always");
    expect(promoWindowStatus("2026-08-01T00:00:00Z", null, now)).toBe("scheduled");
    expect(promoWindowStatus("2026-07-01T00:00:00Z", "2026-08-01T00:00:00Z", now)).toBe("live");
    expect(promoWindowStatus(null, "2026-07-01T00:00:00Z", now)).toBe("expired");
  });
});

describe("appliesToNothing", () => {
  const base: Promotion = {
    id: "pr1",
    name: "P",
    code: null,
    type: "percent_off",
    config: { percent: 10 },
    appliesTo: { scope: "products", ids: [] },
    startsAt: null,
    endsAt: null,
    active: false,
    source: "manual",
  };
  it("flags an id-scoped promo whose ids emptied (§1 delete semantics surface)", () => {
    expect(appliesToNothing(base)).toBe(true);
    expect(appliesToNothing({ ...base, appliesTo: { scope: "all" } })).toBe(false);
    expect(
      appliesToNothing({ ...base, appliesTo: { scope: "brands", ids: ["b1"] } }),
    ).toBe(false);
  });
});
