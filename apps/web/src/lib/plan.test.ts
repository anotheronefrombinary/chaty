/**
 * Plan client-contract unit tests (SPEC §11.5 / §15.2). No DB, no DOM — the
 * fetchers hit a mocked global fetch and the pure helpers are exercised
 * directly. Proves the two change outcomes the Billing page branches on (a
 * hosted-checkout redirect vs. the gateway_pending "contact us" state), the
 * usage-meter / over-limit policy that drives the upgrade CTA, and the
 * trial-ending / low-allowance banner policy.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "./api";
import {
  allowanceLevel,
  formatPlanPrice,
  getPlanStatus,
  isAtOrOverLimit,
  isUpgrade,
  meterLevel,
  meterPercent,
  planLadderIndex,
  recommendedUpgrade,
  requestPlanChange,
  subscriptionStatusMeta,
  trialInfo,
  type CurrentPlanStatus,
} from "./plan";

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

describe("requestPlanChange (gateway-agnostic upgrade path)", () => {
  it("returns the gateway_pending 'contact us' state when no gateway is wired", async () => {
    const fetchMock = mockFetchOnce(
      jsonResponse({
        status: "gateway_pending",
        message: "email billing@chaty.ge",
        requestedPlan: "pro",
      }),
    );
    const outcome = await requestPlanChange("pro");

    expect(outcome).toEqual({
      status: "gateway_pending",
      message: "email billing@chaty.ge",
      requestedPlan: "pro",
    });
    // POSTs the plan id (server owns the price/allowance — client never sends money).
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("/api/admin/plan/change");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body)).toEqual({ plan: "pro" });
  });

  it("returns a redirect outcome once a gateway checkout URL comes back", async () => {
    mockFetchOnce(
      jsonResponse({ status: "redirect", url: "https://pay.example/checkout/abc" }),
    );
    await expect(requestPlanChange("starter")).resolves.toEqual({
      status: "redirect",
      url: "https://pay.example/checkout/abc",
    });
  });

  it("throws an ApiError when the change is forbidden (403, non-owner)", async () => {
    mockFetchOnce(jsonResponse({ error: "forbidden", message: "Owners only." }, 403));
    await expect(requestPlanChange("pro")).rejects.toBeInstanceOf(ApiError);
  });
});

describe("getPlanStatus", () => {
  it("hits the plan endpoint and returns the parsed body", async () => {
    const body = { current: { plan: "trial" }, plans: [], gateway: { checkoutAvailable: false } };
    const fetchMock = mockFetchOnce(jsonResponse(body));
    await expect(getPlanStatus()).resolves.toEqual(body);
    expect(fetchMock.mock.calls[0]![0]).toBe("/api/admin/plan");
  });
});

describe("meterLevel + over-limit CTA policy", () => {
  it("flags at/over cap and stays calm below it", () => {
    expect(meterLevel(0, 50)).toBe("ok");
    expect(meterLevel(40, 50)).toBe("warn"); // 80%
    expect(meterLevel(50, 50)).toBe("at");
    expect(meterLevel(51, 50)).toBe("over");
  });

  it("treats a zero limit as a hard cap (feature not on the plan)", () => {
    expect(meterLevel(0, 0)).toBe("at");
    expect(meterLevel(1, 0)).toBe("over");
  });

  it("isAtOrOverLimit drives the CTA: true only at/over the cap", () => {
    expect(isAtOrOverLimit(49, 50)).toBe(false);
    expect(isAtOrOverLimit(50, 50)).toBe(true);
    expect(isAtOrOverLimit(1, 0)).toBe(true);
    expect(isAtOrOverLimit(0, 0)).toBe(true);
  });

  it("meterPercent clamps to 0–100 and reads a 0 limit as a full bar", () => {
    expect(meterPercent(0, 50)).toBe(0);
    expect(meterPercent(25, 50)).toBe(50);
    expect(meterPercent(80, 50)).toBe(100); // over → clamped
    expect(meterPercent(0, 0)).toBe(100);
  });
});

describe("plan ladder + upgrade targets", () => {
  it("orders trial < starter < pro", () => {
    expect(planLadderIndex("trial")).toBe(0);
    expect(planLadderIndex("starter")).toBe(1);
    expect(planLadderIndex("pro")).toBe(2);
    expect(planLadderIndex("bogus")).toBe(-1);
  });

  it("isUpgrade only when the target is higher on the ladder", () => {
    expect(isUpgrade("trial", "pro")).toBe(true);
    expect(isUpgrade("pro", "starter")).toBe(false);
    expect(isUpgrade("starter", "starter")).toBe(false);
  });

  it("recommends the next plan up, and nothing past the top", () => {
    expect(recommendedUpgrade("trial")).toBe("starter");
    expect(recommendedUpgrade("starter")).toBe("pro");
    expect(recommendedUpgrade("pro")).toBeNull();
  });
});

describe("trialInfo (banner)", () => {
  const base: Pick<CurrentPlanStatus, "plan" | "subscriptionStatus" | "planPeriodEnd"> = {
    plan: "trial",
    subscriptionStatus: "trialing",
    planPeriodEnd: "2026-07-13T00:00:00.000Z",
  };

  it("fires endingSoon within 3 days of the period end", () => {
    const info = trialInfo(base, new Date("2026-07-11T00:00:00.000Z"));
    expect(info.isTrial).toBe(true);
    expect(info.daysLeft).toBe(2);
    expect(info.endingSoon).toBe(true);
  });

  it("stays quiet when the trial has plenty of runway", () => {
    const info = trialInfo(base, new Date("2026-07-01T00:00:00.000Z"));
    expect(info.endingSoon).toBe(false);
    expect(info.daysLeft).toBe(12);
  });

  it("treats an expired trial as endingSoon (daysLeft ≤ 0)", () => {
    const info = trialInfo(base, new Date("2026-07-20T00:00:00.000Z"));
    expect(info.daysLeft).toBeLessThanOrEqual(0);
    expect(info.endingSoon).toBe(true);
  });

  it("never fires for a paid plan", () => {
    const info = trialInfo(
      { plan: "pro", subscriptionStatus: "active", planPeriodEnd: "2026-07-12T00:00:00.000Z" },
      new Date("2026-07-11T00:00:00.000Z"),
    );
    expect(info.isTrial).toBe(false);
    expect(info.endingSoon).toBe(false);
  });
});

describe("allowanceLevel (low monthly credits banner)", () => {
  it("is low with some balance under 10% of the plan allowance", () => {
    expect(allowanceLevel(150, 2000)).toBe("low");
    // exactly 10% is not yet low
    expect(allowanceLevel(200, 2000)).toBe("ok");
  });

  it("defers a zero/empty balance to the persistent low-credit banner", () => {
    expect(allowanceLevel(0, 2000)).toBe("ok");
  });

  it("never fires for a plan without a monthly allowance", () => {
    expect(allowanceLevel(1, 0)).toBe("ok");
  });
});

describe("display helpers", () => {
  it("formats plan prices, with Free for a zero price", () => {
    expect(formatPlanPrice({ priceCents: 0, currency: "usd" })).toBe("Free");
    expect(formatPlanPrice({ priceCents: 2900, currency: "usd" })).toBe("$29.00");
    expect(formatPlanPrice({ priceCents: 9900, currency: "usd" })).toBe("$99.00");
  });

  it("maps subscription statuses to a label + badge tone", () => {
    expect(subscriptionStatusMeta("active")).toEqual({ label: "Active", tone: "success" });
    expect(subscriptionStatusMeta("past_due").tone).toBe("warning");
    expect(subscriptionStatusMeta("canceled").tone).toBe("destructive");
    expect(subscriptionStatusMeta("weird")).toEqual({ label: "weird", tone: "secondary" });
  });
});
