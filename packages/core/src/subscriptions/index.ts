/**
 * @chaty/core subscriptions (SPEC §11.5) — the gateway-agnostic subscription
 * layer. ⚠️ NO Stripe: a merchant-of-record (Paddle / Lemon Squeezy / regional)
 * is chosen later and plugs into the SubscriptionGateway interface; until then
 * the ManualGateway sets plans for pilots with no charge. The monthly allowance
 * rides the existing credit ledger (@chaty/core/billing). Rides the @chaty/core
 * root barrel (the package.json exports map is frozen — same pattern as ./billing).
 */
export {
  SUBSCRIPTION_STATUSES,
  subscriptionStatusSchema,
  isGoodStanding,
  type SubscriptionGateway,
  type SubscriptionGatewayEvent,
  type SubscriptionStatus,
  type CheckoutSession,
  type GatewayTenant,
} from "./gateway";

export {
  setTenantPlan,
  ManualGateway,
  manualGateway,
  type SetTenantPlanOptions,
  type SetTenantPlanResult,
} from "./manual";

export {
  currentPeriod,
  grantMonthlyAllowance,
  grantAllowancesDue,
  type GrantAllowanceResult,
  type GrantAllowancesDueResult,
} from "./allowance";
