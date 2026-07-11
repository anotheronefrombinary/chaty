/**
 * @chaty/core plans (SPEC §11.5) — the entitlement/access layer on top of the
 * prepaid credit meter. PLANS is a config object (like CREDIT_PACKS), not a
 * table; the DB stores only `tenants.plan`. Rides the @chaty/core root barrel
 * (the package.json exports map is frozen — same pattern as ./billing).
 *
 * Pure config helpers (getPlan/planAllows/planLimit) never touch the DB; the
 * entitlement reads (checkEntitlement/checkWithinLimit + counters) are
 * server-side, RLS-bound, and never trust a client-sent plan.
 */
export {
  PLANS,
  PLAN_IDS,
  PLAN_CHANNELS,
  INTEGRATION_PLATFORMS,
  PLAN_BOOLEAN_FEATURES,
  PLAN_LIMIT_KEYS,
  getPlan,
  isPlanId,
  planAllows,
  planLimit,
  planAllowance,
  channelFeature,
  integrationFeature,
  type Plan,
  type PlanId,
  type PlanLimits,
  type PlanLimitKey,
  type PlanFeatureKey,
  type PlanBooleanFeature,
  type PlanChannel,
  type IntegrationPlatform,
} from "./config";

export {
  checkEntitlement,
  checkWithinLimit,
  getTenantPlan,
  getTenantPlanState,
  countChannels,
  countCatalogConnections,
  countProducts,
  countTeamSeats,
  DEFAULT_LIMIT_COUNTERS,
  type EntitlementResult,
  type LimitResult,
  type LimitCounter,
  type TenantPlanState,
} from "./entitlements";
