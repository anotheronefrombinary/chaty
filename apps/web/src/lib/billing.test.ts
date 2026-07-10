/**
 * Billing client-contract unit tests (SPEC §5 / §15.2). No DB, no DOM — the
 * fetchers hit a mocked global fetch, and the pure helpers are exercised
 * directly. Proves the two checkout outcomes the Billing page branches on
 * (Stripe URL redirect vs. the key-gated 503 billing_not_configured) and the
 * §5.5 low-balance policy that drives the persistent banner.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "./api";
import {
  creditBalanceLevel,
  formatCreditDelta,
  formatCredits,
  formatPackPrice,
  formatPerCreditPrice,
  getUsage,
  ledgerEntryKind,
  ledgerReasonMeta,
  listCreditPacks,
  listLedger,
  listRecentHandoffs,
  startCheckout,
  type UsageSummary,
} from "./billing";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function mockFetchOnce(response: Response) {
  const fetchMock = vi.fn().mockResolvedValue(response);
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("startCheckout", () => {
  it("returns a redirect outcome with the Stripe URL on success", async () => {
    const fetchMock = mockFetchOnce(
      jsonResponse({ url: "https://checkout.stripe.com/c/pay/abc" }),
    );
    const outcome = await startCheckout("growth");

    expect(outcome).toEqual({
      status: "redirect",
      url: "https://checkout.stripe.com/c/pay/abc",
    });
    // POSTs the pack id — never a price (server recomputes money).
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("/api/admin/billing/checkout");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body)).toEqual({ packId: "growth" });
  });

  it("returns a not_configured outcome (never throws) on a 503 billing_not_configured", async () => {
    mockFetchOnce(
      jsonResponse(
        { error: "billing_not_configured", message: "Stripe is not set up." },
        503,
      ),
    );
    const outcome = await startCheckout("starter");

    expect(outcome.status).toBe("not_configured");
    expect(outcome).toMatchObject({ message: "Stripe is not set up." });
  });

  it("falls back to a default message when the 503 body has none", async () => {
    mockFetchOnce(new Response("", { status: 503 }));
    const outcome = await startCheckout("starter");

    expect(outcome).toEqual({
      status: "not_configured",
      message: "Billing is not configured yet.",
    });
  });

  it("throws an ApiError on other failures (e.g. 403 forbidden)", async () => {
    mockFetchOnce(
      jsonResponse({ error: "forbidden", message: "Owners only." }, 403),
    );
    await expect(startCheckout("scale")).rejects.toBeInstanceOf(ApiError);
  });

  it("throws when a 200 response is missing the redirect URL", async () => {
    mockFetchOnce(jsonResponse({}));
    await expect(startCheckout("scale")).rejects.toThrow(/redirect URL/i);
  });
});

describe("fetchers unwrap their envelopes and hit the right URL", () => {
  it("getUsage returns the usage summary", async () => {
    const usage: UsageSummary = {
      balance: 42,
      repliesByDay: [{ day: "2026-07-01", replies: 3 }],
      creditsPurchased: 500,
      creditsUsed: 458,
      topQuestions: [{ question: "hours?", count: 9 }],
    };
    const fetchMock = mockFetchOnce(jsonResponse(usage));
    await expect(getUsage()).resolves.toEqual(usage);
    expect(fetchMock.mock.calls[0]![0]).toBe("/api/admin/usage");
  });

  it("listCreditPacks unwraps { packs }", async () => {
    const packs = [
      { id: "starter", credits: 500, priceCents: 1000, currency: "usd", label: "500 credits" },
    ];
    mockFetchOnce(jsonResponse({ packs }));
    await expect(listCreditPacks()).resolves.toEqual(packs);
  });

  it("listLedger sends page + pageSize in the query string", async () => {
    const page = {
      items: [
        { id: 2, delta: -1, reason: "ai_reply", ref: "r2", createdAt: "2026-07-02T00:00:00Z", balanceAfter: 499 },
        { id: 1, delta: 500, reason: "purchase", ref: "cs_1", createdAt: "2026-07-01T00:00:00Z", balanceAfter: 500 },
      ],
      total: 2,
      page: 1,
      pageSize: 15,
    };
    const fetchMock = mockFetchOnce(jsonResponse(page));
    await expect(listLedger({ page: 1, pageSize: 15 })).resolves.toEqual(page);
    expect(fetchMock.mock.calls[0]![0]).toBe(
      "/api/admin/billing/ledger?page=1&pageSize=15",
    );
  });

  it("listRecentHandoffs unwraps { items } and passes the limit", async () => {
    const items = [
      { id: "h1", conversationId: "c1", reason: "pricing", contactEmail: "a@b.co", contactPhone: null, notified: true, createdAt: "2026-07-02T00:00:00Z" },
    ];
    const fetchMock = mockFetchOnce(jsonResponse({ items }));
    await expect(listRecentHandoffs(5)).resolves.toEqual(items);
    expect(fetchMock.mock.calls[0]![0]).toBe("/api/admin/handoffs?limit=5");
  });
});

describe("creditBalanceLevel (SPEC §5.5 — 10% remaining)", () => {
  it("is empty at or below zero", () => {
    expect(creditBalanceLevel({ balance: 0, creditsPurchased: 1000 })).toBe("empty");
    expect(creditBalanceLevel({ balance: -3, creditsPurchased: 1000 })).toBe("empty");
  });

  it("is low strictly under 10% of lifetime purchased", () => {
    expect(creditBalanceLevel({ balance: 99, creditsPurchased: 1000 })).toBe("low");
    // exactly 10% is not yet low
    expect(creditBalanceLevel({ balance: 100, creditsPurchased: 1000 })).toBe("ok");
  });

  it("is ok when healthy, and never 'low' without a purchase baseline", () => {
    expect(creditBalanceLevel({ balance: 800, creditsPurchased: 1000 })).toBe("ok");
    // positive balance but nothing purchased → can't compute a %, treat as ok
    expect(creditBalanceLevel({ balance: 5, creditsPurchased: 0 })).toBe("ok");
  });
});

describe("ledger reason metadata", () => {
  it("maps every known reason to a label and tone", () => {
    for (const reason of ["purchase", "ai_reply", "adjustment", "refund", "expiry"] as const) {
      const meta = ledgerReasonMeta(reason);
      expect(meta.label.length).toBeGreaterThan(0);
      expect(["success", "secondary", "warning", "destructive"]).toContain(meta.tone);
    }
  });

  it("passes an unknown reason through as its own label", () => {
    expect(ledgerReasonMeta("chargeback")).toEqual({
      label: "chargeback",
      tone: "secondary",
    });
  });

  it("classifies consumption vs. credit correctly", () => {
    expect(ledgerEntryKind("ai_reply")).toBe("debit");
    expect(ledgerEntryKind("expiry")).toBe("debit");
    expect(ledgerEntryKind("purchase")).toBe("credit");
    expect(ledgerEntryKind("refund")).toBe("credit");
    expect(ledgerEntryKind("adjustment")).toBe("credit");
  });
});

describe("money + credit formatting (display only)", () => {
  it("groups credit counts", () => {
    expect(formatCredits(1234)).toBe("1,234");
    expect(formatCredits(0)).toBe("0");
  });

  it("signs deltas with a real minus sign", () => {
    expect(formatCreditDelta(500)).toBe("+500");
    expect(formatCreditDelta(-1)).toBe("−1");
    expect(formatCreditDelta(-2000)).toBe("−2,000");
  });

  it("formats pack prices from Stripe minor units", () => {
    expect(formatPackPrice({ priceCents: 1000, currency: "usd" })).toBe("$10.00");
    expect(formatPackPrice({ priceCents: 12000, currency: "usd" })).toBe("$120.00");
  });

  it("formats a per-credit unit price", () => {
    expect(
      formatPerCreditPrice({ id: "starter", credits: 500, priceCents: 1000, currency: "usd", label: "" }),
    ).toBe("$0.020 / credit");
  });
});
