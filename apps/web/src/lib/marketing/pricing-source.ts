/**
 * The public price list, projected from the real entitlement config
 * (`packages/core/src/plans/config.ts`) — SERVER ONLY.
 *
 * `PLANS` is the single source of truth for what a plan costs, allows and
 * limits. The marketing surface reads it rather than restating it, so the page
 * cannot drift from what a signup actually grants. Importing `@chaty/core`
 * chains into `@chaty/db` → `pg`, so this module may only be imported from
 * server components (the pricing teaser and, later, `/pricing`).
 *
 * ⚠️ PRICING_STATUS. Every price in `plans/config.ts` is stamped PLACEHOLDER by
 * the founder. While that is true the public surface must SAY so — and the
 * `/pricing` page must additionally suppress its offers JSON-LD, so Google never
 * caches a price we have not signed off. One constant flip when prices are
 * final; `pricing-source.test.ts` holds the coupling.
 */

import { PLANS, PLAN_IDS, type PlanId } from "@chaty/core";

import { formatPlanPrice, type SerializablePlan } from "@/lib/plan";

export type { PlanId };

/**
 * "placeholder" while `plans/config.ts` still carries the PLACEHOLDER stamp on
 * its prices. Flip to "final" only together with that file.
 */
export const PRICING_STATUS: "placeholder" | "final" = "placeholder";

/** The plan the teaser and the pricing table highlight (mid of the ladder). */
export const RECOMMENDED_PLAN_ID: PlanId = "starter";

/** A plan as the public pages consume it: plain data, no core types leaking. */
export interface PublicPlan {
  id: PlanId;
  label: string;
  priceCents: number;
  currency: string;
  /** Formatted for display ("Free", "$29.00") via the unit-tested helper. */
  price: string;
  trialDays: number;
  monthlyCreditAllowance: number;
  channels: readonly string[];
  integrations: readonly string[];
  features: readonly string[];
  limits: Readonly<Record<string, number>>;
  recommended: boolean;
}

/** Every plan, in ladder order (trial → starter → pro). */
export function publicPlans(): PublicPlan[] {
  return PLAN_IDS.map((id) => {
    const plan = PLANS[id];
    const serializable: Pick<SerializablePlan, "priceCents" | "currency"> = {
      priceCents: plan.priceCents,
      currency: plan.currency,
    };
    return {
      id,
      label: plan.label,
      priceCents: plan.priceCents,
      currency: plan.currency,
      price: formatPlanPrice(serializable),
      trialDays: plan.trialDays,
      monthlyCreditAllowance: plan.monthlyCreditAllowance,
      channels: [...plan.channels],
      integrations: [...plan.integrations],
      features: [...plan.features],
      limits: { ...plan.limits },
      recommended: id === RECOMMENDED_PLAN_ID,
    };
  });
}
