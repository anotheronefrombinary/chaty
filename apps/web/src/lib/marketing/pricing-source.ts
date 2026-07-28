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

import {
  CREDIT_PACKS,
  INTEGRATION_PLATFORMS,
  PLANS,
  PLAN_BOOLEAN_FEATURES,
  PLAN_CHANNELS,
  PLAN_IDS,
  PLAN_LIMIT_KEYS,
  type PlanId,
} from "@chaty/core";

import {
  CHANNEL_LABELS,
  FEATURE_LABELS,
  INTEGRATION_LABELS,
  LIMIT_LABELS,
  formatPlanPrice,
  type PlanLimitKey,
  type SerializablePlan,
} from "@/lib/plan";

import {
  CREDITS_PER_HUMAN_REPLY,
  CREDITS_PER_REPLY,
  DORMANT_CHANNELS,
} from "./home";
import { DEFAULT_LOCALE } from "./i18n";
import { findMarketingRoute } from "./routes";
import { canonicalUrl } from "./seo";

export type { PlanId };

export type PricingStatus = "placeholder" | "final";

/**
 * "placeholder" while `plans/config.ts` still carries the PLACEHOLDER stamp on
 * its prices. Flip to "final" only together with that file.
 */
export const PRICING_STATUS: PricingStatus = "placeholder";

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
  limits: Readonly<Record<PlanLimitKey, number>>;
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

/* ------------------------------------------------ the comparison table -- */

/**
 * A cell in the comparison table. `included`/`excluded` render as a glyph with
 * a visually-hidden word; `value` carries a numeral (a limit, an allowance, a
 * price) and is rendered in `.tnum`.
 */
export type ComparisonCell =
  | { kind: "included" }
  | { kind: "excluded" }
  | { kind: "value"; text: string };

export type ComparisonGroupKey =
  | "plan"
  | "channels"
  | "integrations"
  | "features"
  | "limits";

export interface ComparisonRow {
  /** Stable react key — namespaced like the entitlement keys it mirrors. */
  key: string;
  group: ComparisonGroupKey;
  /** From the shared label maps in `lib/plan.ts` — never retyped here. */
  label: string;
  /**
   * True for the three Meta channels. The plan tables GRANT them, but
   * `isDormantChannel()` holds them closed until Meta App Review clears, so the
   * row must say "pending Meta review" next to its ticks. Never "coming soon".
   */
  pendingMetaReview: boolean;
  /** One cell per plan, in `PLAN_IDS` (ladder) order. */
  cells: readonly ComparisonCell[];
}

/** Row keys that carry a numeral rather than a tick, in dictionary terms. */
export type ComparisonPlanRowKey = "price" | "allowance" | "trial";

const DORMANT: readonly string[] = DORMANT_CHANNELS;

function tick(allowed: boolean): ComparisonCell {
  return allowed ? { kind: "included" } : { kind: "excluded" };
}

function numeral(value: number): ComparisonCell {
  return { kind: "value", text: value.toLocaleString("en-US") };
}

/**
 * The comparison table, GENERATED from the entitlement config: every channel,
 * integration, boolean feature and limit key the plans are actually evaluated
 * against becomes a row, labelled through the same maps the dashboard uses.
 *
 * The point is that the public page cannot drift. Grant `cscart` to Starter, add
 * a fourth channel, rename a limit — the table changes with the code, and
 * nothing here has to be remembered.
 *
 * The `plan` group (price, allowance, trial) is passed in labelled by the
 * caller: those three labels are the only ones with no map in `lib/plan.ts`.
 */
export function comparisonRows(
  planRowLabels: Record<ComparisonPlanRowKey, string>,
): ComparisonRow[] {
  const plans = PLAN_IDS.map((id) => PLANS[id]);

  const row = (
    key: string,
    group: ComparisonGroupKey,
    label: string,
    cells: readonly ComparisonCell[],
    pendingMetaReview = false,
  ): ComparisonRow => ({ key, group, label, pendingMetaReview, cells });

  return [
    row(
      "plan:price",
      "plan",
      planRowLabels.price,
      plans.map((plan) => ({
        kind: "value" as const,
        text: formatPlanPrice(plan),
      })),
    ),
    row(
      "plan:allowance",
      "plan",
      planRowLabels.allowance,
      plans.map((plan) => numeral(plan.monthlyCreditAllowance)),
    ),
    row(
      "plan:trial",
      "plan",
      planRowLabels.trial,
      plans.map((plan) =>
        plan.trialDays > 0 ? numeral(plan.trialDays) : { kind: "excluded" },
      ),
    ),
    ...PLAN_CHANNELS.map((channel) =>
      row(
        `channel:${channel}`,
        "channels",
        CHANNEL_LABELS[channel] ?? channel,
        plans.map((plan) =>
          tick((plan.channels as readonly string[]).includes(channel)),
        ),
        DORMANT.includes(channel),
      ),
    ),
    ...INTEGRATION_PLATFORMS.map((platform) =>
      row(
        `integration:${platform}`,
        "integrations",
        INTEGRATION_LABELS[platform] ?? platform,
        plans.map((plan) =>
          tick((plan.integrations as readonly string[]).includes(platform)),
        ),
      ),
    ),
    ...PLAN_BOOLEAN_FEATURES.map((feature) =>
      row(
        feature,
        "features",
        FEATURE_LABELS[feature] ?? feature,
        plans.map((plan) =>
          tick((plan.features as readonly string[]).includes(feature)),
        ),
      ),
    ),
    ...PLAN_LIMIT_KEYS.map((key) =>
      row(
        `limit:${key}`,
        "limits",
        LIMIT_LABELS[key as PlanLimitKey] ?? key,
        plans.map((plan) => numeral(plan.limits[key])),
      ),
    ),
  ];
}

/* ----------------------------------------------------- the credit packs -- */

export interface PublicCreditPack {
  id: string;
  label: string;
  credits: number;
  priceCents: number;
  currency: string;
  /** Formatted pack price ("$10.00"). */
  price: string;
  /** Formatted price of ONE reply ("$0.020") — the number that compares packs. */
  perReply: string;
}

/**
 * Per-reply price: the pack price divided by the credits it grants, at one more
 * decimal than the currency's own (a reply costs fractions of a cent-pair, and
 * rounding to $0.02 would erase the volume discount the packs exist to show).
 */
export function formatPerReplyPrice(
  pack: Pick<PublicCreditPack, "priceCents" | "credits" | "currency">,
): string {
  if (pack.credits <= 0) return "—";
  const currency = pack.currency.toUpperCase();
  try {
    const base = new Intl.NumberFormat("en-US", { style: "currency", currency });
    const digits = base.resolvedOptions().maximumFractionDigits ?? 2;
    const minorPerMajor = 10 ** digits;
    return new Intl.NumberFormat("en-US", {
      style: "currency",
      currency,
      minimumFractionDigits: digits + 1,
      maximumFractionDigits: digits + 1,
    }).format(pack.priceCents / minorPerMajor / pack.credits);
  } catch {
    return `${(pack.priceCents / 100 / pack.credits).toFixed(3)} ${currency}`;
  }
}

/** Every top-up pack, in config order (smallest → largest). */
export function publicCreditPacks(): PublicCreditPack[] {
  return CREDIT_PACKS.map((pack) => ({
    id: pack.id,
    label: pack.label,
    credits: pack.credits,
    priceCents: pack.priceCents,
    currency: pack.currency,
    price: formatPlanPrice(pack),
    perReply: formatPerReplyPrice(pack),
  }));
}

/* --------------------------------------------------- the credit ledger -- */

export type CreditLedgerRowKey =
  | "aiReply"
  | "playground"
  | "takeover"
  | "failed"
  | "contactForm"
  | "catalog"
  | "order";

/**
 * What a reply costs, and what is free. `credits` carries the numeral (rendered
 * `.tnum`); `free` and `refunded` are words the dictionary supplies.
 */
export type CreditCost =
  | { kind: "credits"; value: number }
  | { kind: "free" }
  | { kind: "refunded" };

export interface CreditLedgerRow {
  key: CreditLedgerRowKey;
  cost: CreditCost;
}

/**
 * The billing ledger, verified against the code paths that write it:
 *   aiReply     `lib/chat/reservation.ts` reserves exactly one credit per reply
 *   playground  `api/admin/playground/_lib.ts` has NO credit collaborator (§14.2)
 *   takeover    the handler pauses before the reservation — no ledger row at all
 *   failed      `refundCredit()` compensates any reply that never landed (§5.3)
 *   contactForm `lib/chat/contact.ts` writes handoffs, never the credit ledger
 *   catalog     ingest/sync/embedding run in the worker; credits are chat-only
 *   order       preview/create are tools inside a reply already paid for
 */
export const CREDIT_LEDGER: readonly CreditLedgerRow[] = [
  { key: "aiReply", cost: { kind: "credits", value: CREDITS_PER_REPLY } },
  { key: "playground", cost: { kind: "free" } },
  {
    key: "takeover",
    cost: { kind: "credits", value: CREDITS_PER_HUMAN_REPLY },
  },
  { key: "failed", cost: { kind: "refunded" } },
  { key: "contactForm", cost: { kind: "free" } },
  { key: "catalog", cost: { kind: "free" } },
  { key: "order", cost: { kind: "free" } },
];

/* ------------------------------------------------- placeholder coupling -- */

/**
 * While prices are indicative the page must SAY so — and must not emit
 * structured pricing data. The two are one decision expressed twice, so both
 * read this and `pricing-source.test.ts` asserts they can never disagree.
 */
export function showsIndicativeBadge(
  status: PricingStatus = PRICING_STATUS,
): boolean {
  return status === "placeholder";
}

/**
 * `Product`+`offers` JSON-LD for the plan ladder — or `null` while the prices
 * are placeholders. A cached rich-result price we have not signed off is far
 * worse than no rich result: it follows customers into search for weeks after
 * the real number lands.
 */
export function pricingJsonLd(
  status: PricingStatus = PRICING_STATUS,
  env: Record<string, string | undefined> = process.env,
): Record<string, unknown> | null {
  if (status === "placeholder") return null;
  // The canonical URL comes from the routes manifest, so the structured data
  // can never point somewhere the sitemap and the canonical tag do not.
  const url = canonicalUrl(findMarketingRoute("pricing")!, DEFAULT_LOCALE, env);
  return {
    "@context": "https://schema.org",
    "@type": "Product",
    name: "chaty",
    description:
      "Customer-support AI for online stores, answering from the store's own catalog and knowledge.",
    url,
    offers: publicPlans().map((plan) => ({
      "@type": "Offer",
      name: plan.label,
      url,
      price: (plan.priceCents / 100).toFixed(2),
      priceCurrency: plan.currency.toUpperCase(),
      availability: "https://schema.org/InStock",
      category: "SubscriptionPlan",
    })),
  };
}
