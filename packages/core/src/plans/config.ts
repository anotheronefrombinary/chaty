/**
 * SPEC §11.5 — subscription plan CONFIG (the ACCESS layer on top of the prepaid
 * credit meter). This is a config object, NOT a table — exactly like
 * CREDIT_PACKS (§5.1). One source of truth: what each plan gates (channels,
 * integrations, boolean features), its hard LIMITS, its monthly credit
 * allowance, its trial length, and a display label + price PLACEHOLDER.
 *
 * ⚠️ PLACEHOLDER PRICES & ALLOWANCES. The founder finalizes real prices and the
 * merchant-of-record (Paddle / Lemon Squeezy / regional — NOT Stripe Billing)
 * owns the real price ids. Everything money- or allowance-shaped below is a
 * deliberately conservative placeholder living in THIS ONE file — launch tuning
 * is a single edit here, never scattered through code.
 *
 * The DB stores only `tenants.plan` (a plan id string). What that plan ALLOWS
 * lives here, so entitlement decisions never depend on a client-sent plan and a
 * plan's meaning can change without a migration.
 */

/** The three plan ids. `tenants.plan` is always one of these (default 'trial'). */
export const PLAN_IDS = ["trial", "starter", "pro"] as const;
export type PlanId = (typeof PLAN_IDS)[number];

/**
 * Channel platforms that can be gated per plan. Named PlanChannel (the
 * @chaty/core/channels module owns the name `ChannelPlatform` for the four
 * connection platforms) because this set is a SUPERSET: `widget` is the
 * always-on core product (every plan allows it and it does NOT count against
 * maxChannels — it is not a channel_connections row); the rest map 1:1 to
 * channel_connections.platform, so a channels `ChannelPlatform` value is always
 * a valid PlanChannel.
 */
export const PLAN_CHANNELS = [
  "widget",
  "telegram",
  "whatsapp",
  "messenger",
  "instagram",
] as const;
export type PlanChannel = (typeof PLAN_CHANNELS)[number];

/** Catalog-sync integrations that can be gated per plan (catalog_connections.platform). */
export const INTEGRATION_PLATFORMS = ["woocommerce", "shopify", "cscart"] as const;
export type IntegrationPlatform = (typeof INTEGRATION_PLATFORMS)[number];

/** Boolean product features gated per plan. */
export const PLAN_BOOLEAN_FEATURES = ["playground", "inbox"] as const;
export type PlanBooleanFeature = (typeof PLAN_BOOLEAN_FEATURES)[number];

/**
 * A namespaced feature key accepted by planAllows / checkEntitlement. Namespaced
 * strings (not object identities) so they cross package boundaries cleanly, log
 * readably, and are trivial to validate at a route boundary. Build them with the
 * channelFeature / integrationFeature helpers for refactor-safety.
 */
export type PlanFeatureKey =
  | `channel:${PlanChannel}`
  | `integration:${IntegrationPlatform}`
  | PlanBooleanFeature;

/** Build the feature key for connecting a channel platform. */
export function channelFeature(platform: PlanChannel): PlanFeatureKey {
  return `channel:${platform}`;
}
/** Build the feature key for connecting a catalog integration. */
export function integrationFeature(platform: IntegrationPlatform): PlanFeatureKey {
  return `integration:${platform}`;
}

/** Hard per-plan limits — the counters checkWithinLimit enforces. */
export interface PlanLimits {
  /** Max connected channels (channel_connections rows; the widget is exempt). */
  maxChannels: number;
  /** Max store catalog connections (catalog_connections rows). */
  maxCatalogConnections: number;
  /** Max products in the catalog (products rows). */
  maxProducts: number;
  /** Max team seats (tenant_members rows). */
  maxTeamSeats: number;
}
export const PLAN_LIMIT_KEYS = [
  "maxChannels",
  "maxCatalogConnections",
  "maxProducts",
  "maxTeamSeats",
] as const;
export type PlanLimitKey = keyof PlanLimits;

export interface Plan {
  id: PlanId;
  /** Display label — PLACEHOLDER (founder finalizes copy). */
  label: string;
  /**
   * Monthly price in the currency's MINOR unit (cents) — PLACEHOLDER. trial = 0.
   * The gateway owns the real price ids; this is for display + sanity only.
   */
  priceCents: number;
  /** ISO-4217, lowercase — PLACEHOLDER (matches the CREDIT_PACKS convention). */
  currency: string;
  /** Trial length in days (only meaningful for the trial plan; 0 for paid). */
  trialDays: number;
  /** Credits granted at the start of each billing month (§11.5 allowance) — PLACEHOLDER. */
  monthlyCreditAllowance: number;
  /** Channel platforms this plan may connect (always includes 'widget'). */
  channels: readonly PlanChannel[];
  /** Catalog integrations this plan may connect. */
  integrations: readonly IntegrationPlatform[];
  /** Boolean features unlocked by this plan. */
  features: readonly PlanBooleanFeature[];
  /** Hard limits (the checkWithinLimit counters). */
  limits: PlanLimits;
}

/**
 * The plan table. ⚠️ Every price / allowance / limit is a PLACEHOLDER — tune
 * before charging real money. Ordering trial → starter → pro is the upgrade
 * ladder (used for display); trial is the most restrictive so it is also the
 * fail-closed fallback for an unrecognized plan id (see getPlan).
 */
export const PLANS: Readonly<Record<PlanId, Plan>> = {
  trial: {
    id: "trial",
    label: "Trial", // PLACEHOLDER
    priceCents: 0,
    currency: "usd", // PLACEHOLDER
    trialDays: 14, // PLACEHOLDER
    monthlyCreditAllowance: 200, // PLACEHOLDER
    // §11.5 example: trial = widget + telegram only.
    channels: ["widget", "telegram"],
    integrations: [],
    // Playground must work at balance 0 for onboarding (§14.2); inbox is paid-only.
    features: ["playground"],
    limits: {
      maxChannels: 1,
      maxCatalogConnections: 0,
      maxProducts: 50,
      maxTeamSeats: 1,
    },
  },
  starter: {
    id: "starter",
    label: "Starter", // PLACEHOLDER
    priceCents: 2900, // PLACEHOLDER ($29/mo)
    currency: "usd", // PLACEHOLDER
    trialDays: 0,
    monthlyCreditAllowance: 2000, // PLACEHOLDER
    channels: ["widget", "telegram", "whatsapp"],
    integrations: ["woocommerce", "shopify"],
    features: ["playground", "inbox"],
    limits: {
      maxChannels: 3,
      maxCatalogConnections: 1,
      maxProducts: 1000,
      maxTeamSeats: 3,
    },
  },
  pro: {
    id: "pro",
    label: "Pro", // PLACEHOLDER
    priceCents: 9900, // PLACEHOLDER ($99/mo)
    currency: "usd", // PLACEHOLDER
    trialDays: 0,
    monthlyCreditAllowance: 10000, // PLACEHOLDER
    // §11.5 example: pro = all channels.
    channels: ["widget", "telegram", "whatsapp", "messenger", "instagram"],
    integrations: ["woocommerce", "shopify", "cscart"],
    features: ["playground", "inbox"],
    limits: {
      maxChannels: 10,
      maxCatalogConnections: 5,
      maxProducts: 100000,
      maxTeamSeats: 10,
    },
  },
};

/** Type guard: is this string a known plan id? */
export function isPlanId(id: string): id is PlanId {
  return (PLAN_IDS as readonly string[]).includes(id);
}

/**
 * Look up a plan by id. FAIL-CLOSED: an unrecognized id (e.g. a corrupted or
 * future plan value in the DB) falls back to the TRIAL plan — the most
 * restrictive — so entitlement decisions never accidentally over-grant. This
 * makes getPlan / planAllows / planLimit total functions that never throw,
 * which is exactly what server-side entitlement checks want.
 */
export function getPlan(id: string): Plan {
  return isPlanId(id) ? PLANS[id] : PLANS.trial;
}

/** Does `plan` allow `feature`? Pure config read; unknown feature → false. */
export function planAllows(plan: string, feature: PlanFeatureKey): boolean {
  const p = getPlan(plan);
  if (feature.startsWith("channel:")) {
    const platform = feature.slice("channel:".length) as PlanChannel;
    return p.channels.includes(platform);
  }
  if (feature.startsWith("integration:")) {
    const platform = feature.slice("integration:".length) as IntegrationPlatform;
    return p.integrations.includes(platform);
  }
  return (p.features as readonly string[]).includes(feature);
}

/** The numeric limit `key` for `plan`. Pure config read. */
export function planLimit(plan: string, key: PlanLimitKey): number {
  return getPlan(plan).limits[key];
}

/** The plan's monthly credit allowance (0 if none). Pure config read. */
export function planAllowance(plan: string): number {
  return getPlan(plan).monthlyCreditAllowance;
}
