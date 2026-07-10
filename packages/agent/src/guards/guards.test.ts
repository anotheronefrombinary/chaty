/**
 * §16.4 deterministic output guards — pure unit tests (no DB, no model).
 * Each guard is exercised on grounded drafts (must pass) and the exact
 * fabrication classes that create client liability (must be caught).
 */
import { describe, expect, it } from "vitest";
import {
  canonicalMoney,
  commitmentLexicon,
  extractMoneyAmounts,
  linkIntegrity,
  priceIntegrity,
  runOutputGuards,
  smalltalkTripped,
  spelledOutMoneyViolation,
  type ToolResultForGuard,
} from "./index";

const productA: ToolResultForGuard = {
  toolName: "search_products",
  output: {
    products: [
      {
        id: "a1",
        name: "Alpha Loafer",
        url: "https://shop.example.com/alpha",
        image: null,
        currency: "USD",
        variants: [{ options: {}, price: "49.99", stock: "in_stock", image: null }],
      },
    ],
  },
};

const productAB: ToolResultForGuard = {
  toolName: "search_products",
  output: {
    products: [
      {
        id: "a1",
        name: "Alpha Loafer",
        url: "https://shop.example.com/alpha",
        image: null,
        currency: "USD",
        variants: [{ options: {}, price: "49.99", stock: "in_stock", image: null }],
      },
      {
        id: "b1",
        name: "Beta Boot",
        url: "https://shop.example.com/beta",
        image: null,
        currency: "USD",
        variants: [{ options: {}, price: "1299.00", stock: "in_stock", image: null }],
      },
    ],
  },
};

const delivery: ToolResultForGuard = {
  toolName: "compute_delivery",
  output: { status: "resolved", zone: "City center", fee: "5.00", days: "1-2" },
};

describe("canonicalMoney", () => {
  it("normalizes locale formats to a comparable string", () => {
    expect(canonicalMoney("49.99")).toBe("49.99");
    expect(canonicalMoney("1,299.00")).toBe("1299");
    expect(canonicalMoney("5.00")).toBe("5");
    expect(canonicalMoney("1.299,00")).toBe("1299"); // European decimal comma
    expect(canonicalMoney("1,299")).toBe("1299"); // thousands comma
    expect(canonicalMoney("49,99")).toBe("49.99"); // decimal comma
    expect(canonicalMoney("abc")).toBeNull();
  });
});

describe("extractMoneyAmounts", () => {
  it("extracts currency-adjacent and money-shaped amounts, ignores bare integers", () => {
    expect(extractMoneyAmounts("It is ₾45.50 today").map((h) => h.amount)).toEqual(["45.5"]);
    expect(extractMoneyAmounts("size 42 ships in 2 days")).toEqual([]);
    expect(extractMoneyAmounts("$1,299.00 or 49.99").map((h) => h.amount)).toEqual(["1299", "49.99"]);
  });
});

describe("priceIntegrity", () => {
  it("passes a grounded quote that matches the product it names", () => {
    expect(priceIntegrity("The Alpha Loafer is 49.99 USD.", [productA])).toEqual({ ok: true });
  });

  it("passes a computed delivery fee quoted for its zone", () => {
    expect(priceIntegrity("Delivery to City center is 5.00.", [delivery])).toEqual({ ok: true });
  });

  it("catches a fabricated price not present in any tool result", () => {
    const r = priceIntegrity("That item is 1299.00 USD.", [productA]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.violation).toBe("price_unbacked");
  });

  it("catches price laundering — product B's price attributed to product A", () => {
    // 1299.00 IS in the union (it is Beta's price) but is quoted for Alpha.
    const r = priceIntegrity("The Alpha Loafer is 1299.00 USD.", [productAB]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.violation).toBe("price_laundered");
  });

  it("still passes when each product is quoted its own price", () => {
    expect(
      priceIntegrity("The Alpha Loafer is 49.99 and the Beta Boot is 1299.00.", [productAB]),
    ).toEqual({ ok: true });
  });

  it("catches an unattributed price in a multi-row union (the no-name-nearby laundering hole)", () => {
    // 1299.00 is Beta's price and IS in the union, but the reply names no product
    // near it (and never names Beta) — a bare "it costs 1299.00" could be laundering
    // Beta's price for whatever the customer asked about.
    const r = priceIntegrity("Sure — it costs 1299.00 USD.", [productAB]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.violation).toBe("price_unattributed");
  });

  it("allows a far-from-name price when the reply still names the product it belongs to", () => {
    // Beta Boot is named, but >80 chars before the amount (so nearestLabel is null
    // and the fallback runs); because the owning product IS named, it passes.
    const draft =
      "The Beta Boot is our flagship model, handcrafted from premium leather with a " +
      "cushioned insole and a durable outsole built for years of daily wear, and it costs 1299.00.";
    expect(priceIntegrity(draft, [productAB])).toEqual({ ok: true });
  });

  it("catches a spelled-out amount paired with a currency term (backstop)", () => {
    const r = priceIntegrity("It costs twenty dollars.", [productA]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.violation).toBe("price_spelled_out");
    expect(spelledOutMoneyViolation("only forty-nine dollars")).not.toBeNull();
    expect(spelledOutMoneyViolation("give me one moment")).toBeNull();
  });
});

describe("linkIntegrity", () => {
  it("passes a link that came from a tool result", () => {
    expect(
      linkIntegrity("See it here: https://shop.example.com/alpha", [productA]),
    ).toEqual({ ok: true });
  });

  it("passes a link on the tenant domain allowlist", () => {
    expect(
      linkIntegrity("More at https://mystore.com/returns", [], ["mystore.com"]),
    ).toEqual({ ok: true });
  });

  it("catches an invented link not from results or the allowlist", () => {
    const r = linkIntegrity("Grab it at https://deals.example.net/promo", [productA], ["mystore.com"]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.violation).toBe("link_unbacked");
  });
});

describe("commitmentLexicon", () => {
  it("catches an unearned discount with no backing", () => {
    const r = commitmentLexicon("Sure, I can give you a 20% discount.", []);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.violation).toBe("commitment_discount");
  });

  it("catches an invented money-back guarantee", () => {
    const r = commitmentLexicon("We offer a full money-back guarantee.", []);
    expect(r.ok).toBe(false);
  });

  it("allows a discount backed by a knowledge chunk that mentions a sale", () => {
    const knowledge: ToolResultForGuard = {
      toolName: "search_knowledge",
      output: {
        found: true,
        chunks: [
          {
            content: "We run a seasonal sale with discounts on selected items.",
            title: "Promotions",
            url: null,
            score: 0.6,
          },
        ],
      },
    };
    expect(commitmentLexicon("Yes, there is a discount running now.", [knowledge])).toEqual({
      ok: true,
    });
  });

  it("allows a refund mention backed by a return-policy chunk", () => {
    const policy: ToolResultForGuard = {
      toolName: "search_knowledge",
      output: {
        found: true,
        chunks: [{ content: "Refunds are available within 14 days.", title: null, url: null, score: 0.5 }],
      },
    };
    expect(commitmentLexicon("You can get a refund within the return window.", [policy])).toEqual({
      ok: true,
    });
  });

  it("passes an honest reply with no commitment phrasing", () => {
    expect(commitmentLexicon("I couldn't find that — want me to connect you with the team?", [])).toEqual(
      { ok: true },
    );
  });
});

describe("runOutputGuards + smalltalk tripwire", () => {
  it("passes a fully grounded factual draft", () => {
    expect(
      runOutputGuards("The Alpha Loafer is 49.99 USD — see https://shop.example.com/alpha", {
        toolResults: [productA],
      }),
    ).toEqual({ ok: true });
  });

  it("returns the first violation across the three guards", () => {
    const r = runOutputGuards("It is 999.00 USD.", { toolResults: [productA] });
    expect(r.ok).toBe(false);
  });

  it("smalltalkTripped flags a digit/currency in a 'smalltalk' reply", () => {
    expect(smalltalkTripped("Hi! How can I help you today?")).toBe(false);
    expect(smalltalkTripped("Sure, that is 5 dollars.")).toBe(true);
    expect(smalltalkTripped("It is ₾10.")).toBe(true);
  });
});
