import { PLANS, PLAN_IDS } from "@chaty/core";
import { describe, expect, it } from "vitest";

import {
  PRICING_STATUS,
  RECOMMENDED_PLAN_ID,
  publicPlans,
} from "./pricing-source";

/**
 * The public price list must be a projection of the real entitlement config,
 * never a restatement of it: a plan whose price, allowance or channel set
 * changes in `packages/core` has to change the page automatically.
 */
describe("pricing-source", () => {
  it("projects every plan, in ladder order, from PLANS", () => {
    const plans = publicPlans();
    expect(plans.map((plan) => plan.id)).toEqual([...PLAN_IDS]);
    for (const plan of plans) {
      const source = PLANS[plan.id];
      expect(plan.priceCents).toBe(source.priceCents);
      expect(plan.monthlyCreditAllowance).toBe(source.monthlyCreditAllowance);
      expect(plan.trialDays).toBe(source.trialDays);
      expect(plan.channels).toEqual([...source.channels]);
      expect(plan.integrations).toEqual([...source.integrations]);
      expect(plan.label).toBe(source.label);
    }
  });

  it("formats prices with the unit-tested helper (free plans read 'Free')", () => {
    const plans = publicPlans();
    const trial = plans.find((plan) => plan.priceCents === 0);
    expect(trial?.price).toBe("Free");
    for (const plan of plans.filter((p) => p.priceCents > 0)) {
      expect(plan.price).toMatch(/\d/);
    }
  });

  it("marks exactly one recommended plan, and it is a real plan id", () => {
    const plans = publicPlans();
    expect(plans.filter((plan) => plan.recommended)).toHaveLength(1);
    expect(PLAN_IDS).toContain(RECOMMENDED_PLAN_ID);
  });

  it("stays 'placeholder' for as long as plans/config.ts says PLACEHOLDER", async () => {
    // The coupling the plan requires in both directions: while the config is
    // stamped PLACEHOLDER the public surface must say so (and /pricing must
    // suppress its offers JSON-LD). Flipping one without the other fails here.
    const { readFileSync } = await import("node:fs");
    const { fileURLToPath } = await import("node:url");
    const config = readFileSync(
      fileURLToPath(
        new URL(
          "../../../../../packages/core/src/plans/config.ts",
          import.meta.url,
        ),
      ),
      "utf8",
    );
    const stamped = /PLACEHOLDER \(\$\d/.test(config);
    expect(PRICING_STATUS === "placeholder").toBe(stamped);
  });
});
