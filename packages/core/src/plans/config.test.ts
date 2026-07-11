/**
 * Pure config-helper tests (SPEC §11.5) — no DB. Pins the plan gates the
 * enforcement middleware and 3 downstream agents code against.
 */
import { describe, expect, it } from "vitest";
import {
  channelFeature,
  getPlan,
  integrationFeature,
  isPlanId,
  PLAN_IDS,
  PLANS,
  planAllowance,
  planAllows,
  planLimit,
} from "./config";

describe("plan config (§11.5)", () => {
  it("PLANS covers exactly the three plan ids, each self-consistent", () => {
    expect(Object.keys(PLANS).sort()).toEqual([...PLAN_IDS].sort());
    for (const id of PLAN_IDS) {
      expect(PLANS[id].id).toBe(id);
      // Every plan allows the always-on widget.
      expect(PLANS[id].channels).toContain("widget");
    }
  });

  it("getPlan falls back to trial (fail-closed) on an unknown id", () => {
    expect(getPlan("pro").id).toBe("pro");
    expect(getPlan("does-not-exist").id).toBe("trial");
    expect(getPlan("").id).toBe("trial");
  });

  it("isPlanId narrows only the three ids", () => {
    expect(isPlanId("trial")).toBe(true);
    expect(isPlanId("pro")).toBe(true);
    expect(isPlanId("enterprise")).toBe(false);
  });

  it("planAllows gates channels per the §11.5 examples", () => {
    // trial = widget + telegram only.
    expect(planAllows("trial", channelFeature("widget"))).toBe(true);
    expect(planAllows("trial", channelFeature("telegram"))).toBe(true);
    expect(planAllows("trial", channelFeature("whatsapp"))).toBe(false);
    expect(planAllows("trial", channelFeature("instagram"))).toBe(false);
    // pro = all channels.
    expect(planAllows("pro", channelFeature("instagram"))).toBe(true);
    expect(planAllows("pro", channelFeature("messenger"))).toBe(true);
  });

  it("planAllows gates integrations and boolean features", () => {
    expect(planAllows("trial", integrationFeature("woocommerce"))).toBe(false);
    expect(planAllows("starter", integrationFeature("woocommerce"))).toBe(true);
    expect(planAllows("starter", integrationFeature("cscart"))).toBe(false);
    expect(planAllows("pro", integrationFeature("cscart"))).toBe(true);
    // playground is on every plan (onboarding at balance 0, §14.2); inbox is paid.
    expect(planAllows("trial", "playground")).toBe(true);
    expect(planAllows("trial", "inbox")).toBe(false);
    expect(planAllows("pro", "inbox")).toBe(true);
  });

  it("an unrecognized plan folds to the most-restrictive gates (fail-closed)", () => {
    expect(planAllows("nonsense", channelFeature("whatsapp"))).toBe(false);
    expect(planAllows("nonsense", channelFeature("widget"))).toBe(true); // trial still has widget
    expect(planLimit("nonsense", "maxProducts")).toBe(PLANS.trial.limits.maxProducts);
  });

  it("planLimit and planAllowance read the numeric config", () => {
    expect(planLimit("trial", "maxCatalogConnections")).toBe(0);
    expect(planLimit("pro", "maxChannels")).toBe(PLANS.pro.limits.maxChannels);
    expect(planAllowance("starter")).toBe(PLANS.starter.monthlyCreditAllowance);
    expect(planAllowance("trial")).toBeGreaterThan(0);
  });
});
