/**
 * Server logic for the plan/billing dashboard (SPEC §11.5 / §15.2). Kept out of
 * the route files so it is unit-testable against a live tenant.
 *
 *   buildPlanStatus(tenantId)  → the current plan + CURRENT USAGE vs the plan's
 *                                limits + the full plan catalog for comparison.
 *   requestPlanChange(...)     → the owner-initiated upgrade/downgrade path.
 *
 * ⚠️ NO payment gateway yet (the founder hasn't chosen the merchant-of-record —
 * Paddle / Lemon Squeezy / regional — NOT Stripe Billing). So a plan CHANGE is
 * NOT self-serve: requestPlanChange redirects to a gateway checkout ONLY when a
 * SubscriptionGateway with createCheckout is wired (resolveCheckoutGateway),
 * and otherwise returns a `gateway_pending` "contact us" state. It NEVER sets a
 * paid plan itself — the privileged setTenantPlan is platform-admin / gateway
 * only. Credit top-up packs are unchanged (see ../billing).
 */
import {
  countCatalogConnections,
  countChannels,
  countProducts,
  countTeamSeats,
  drizzleOperators,
  getTenantPlanState,
  PLAN_IDS,
  PLAN_LIMIT_KEYS,
  PLANS,
  type GatewayTenant,
  type Plan,
  type PlanId,
  type PlanLimitKey,
  type SubscriptionGateway,
} from "@chaty/core";
import { tenants, withTenant } from "@chaty/db";

// ---------------------------------------------------------------------------
// Response shapes (JSON over the wire — timestamps are ISO strings). The client
// mirror lives in apps/web/src/lib/plan.ts (same split as billing.ts).
// ---------------------------------------------------------------------------

/** One limit's current usage vs the plan cap (client renders the meter + CTA). */
export interface PlanUsage {
  key: PlanLimitKey;
  current: number;
  limit: number;
}

/** A plan, flattened to plain JSON for the comparison grid (no readonly arrays). */
export interface SerializablePlan {
  id: PlanId;
  label: string;
  priceCents: number;
  currency: string;
  trialDays: number;
  monthlyCreditAllowance: number;
  channels: string[];
  integrations: string[];
  features: string[];
  limits: Record<PlanLimitKey, number>;
}

export interface CurrentPlanStatus {
  plan: PlanId;
  planLabel: string;
  subscriptionStatus: string;
  planPeriodEnd: string | null;
  priceCents: number;
  currency: string;
  trialDays: number;
  monthlyAllowance: number;
  allowanceGrantedPeriod: string | null;
  usage: PlanUsage[];
  features: {
    channels: string[];
    integrations: string[];
    booleanFeatures: string[];
  };
}

export interface PlanStatusResponse {
  current: CurrentPlanStatus;
  /** The full catalog, trial→starter→pro, for the comparison grid. */
  plans: SerializablePlan[];
  /** Whether the Upgrade CTA will redirect to a hosted checkout vs. "contact us". */
  gateway: { checkoutAvailable: boolean };
}

function serializePlan(p: Plan): SerializablePlan {
  return {
    id: p.id,
    label: p.label,
    priceCents: p.priceCents,
    currency: p.currency,
    trialDays: p.trialDays,
    monthlyCreditAllowance: p.monthlyCreditAllowance,
    channels: [...p.channels],
    integrations: [...p.integrations],
    features: [...p.features],
    limits: { ...p.limits },
  };
}

/**
 * Build the tenant's plan status with LIVE usage counts. Every read is
 * RLS-bound (withTenant, inside the count helpers + getTenantPlanState) and the
 * plan comes from the DB — never a client-sent value. The plan catalog + limits
 * come from @chaty/core config (one source of truth), so a plan's meaning can
 * change without a migration or a client deploy.
 */
export async function buildPlanStatus(
  tenantId: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<PlanStatusResponse> {
  const [state, channels, catalog, products, seats] = await Promise.all([
    getTenantPlanState(tenantId),
    countChannels(tenantId),
    countCatalogConnections(tenantId),
    countProducts(tenantId),
    countTeamSeats(tenantId),
  ]);

  const cfg = state.config;
  const counts: Record<PlanLimitKey, number> = {
    maxChannels: channels,
    maxCatalogConnections: catalog,
    maxProducts: products,
    maxTeamSeats: seats,
  };
  const usage: PlanUsage[] = PLAN_LIMIT_KEYS.map((key) => ({
    key,
    current: counts[key],
    limit: cfg.limits[key],
  }));

  return {
    current: {
      plan: state.plan,
      planLabel: cfg.label,
      subscriptionStatus: state.subscriptionStatus,
      planPeriodEnd: state.planPeriodEnd ? state.planPeriodEnd.toISOString() : null,
      priceCents: cfg.priceCents,
      currency: cfg.currency,
      trialDays: cfg.trialDays,
      monthlyAllowance: cfg.monthlyCreditAllowance,
      allowanceGrantedPeriod: state.allowanceGrantedPeriod,
      usage,
      features: {
        channels: [...cfg.channels],
        integrations: [...cfg.integrations],
        booleanFeatures: [...cfg.features],
      },
    },
    plans: PLAN_IDS.map((id) => serializePlan(PLANS[id])),
    gateway: { checkoutAvailable: resolveCheckoutGateway(env) !== null },
  };
}

// ---------------------------------------------------------------------------
// Owner-initiated plan change (gateway-agnostic)
// ---------------------------------------------------------------------------

export const GATEWAY_PENDING_MESSAGE =
  "Plan changes aren't self-serve yet — email billing@chaty.ge and we'll switch your plan.";

export type PlanChangeResult =
  | { status: "redirect"; url: string }
  | { status: "gateway_pending"; message: string; requestedPlan: PlanId };

/**
 * Resolve the merchant-of-record checkout gateway, or null when none is wired.
 *
 * ⚠️ There is NO gateway today — the founder chooses Paddle / Lemon Squeezy /
 * regional later (NOT Stripe Billing). When one lands, construct + return it
 * here, gated on its own secret (exactly how getStripe() key-gates credit
 * checkout). The change route then redirects to createCheckout with no route
 * change; until then it returns the gateway_pending "contact us" state.
 */
export function resolveCheckoutGateway(
  _env: NodeJS.ProcessEnv = process.env,
): SubscriptionGateway | null {
  return null;
}

async function readTenantRow(tenantId: string): Promise<GatewayTenant> {
  const { eq } = drizzleOperators();
  const rows = await withTenant(tenantId, (tx) =>
    tx.select().from(tenants).where(eq(tenants.id, tenantId)).limit(1),
  );
  const row = rows[0];
  // Defensive: unreachable in a real request — requireTenant has already
  // resolved this tenant's membership before the route calls in.
  if (!row) throw new Error(`plan change: tenant ${tenantId} not found`);
  return row;
}

/**
 * Handle an owner's request to move to `planId`. If a real gateway with
 * createCheckout is wired, start a hosted checkout and hand back its URL;
 * otherwise return the gateway_pending "contact us" state. This NEVER changes
 * the plan itself — a paid upgrade must go through the gateway (or a
 * platform-admin manual set), never a self-serve write here.
 */
export async function requestPlanChange(
  tenantId: string,
  planId: PlanId,
  gateway: SubscriptionGateway | null,
): Promise<PlanChangeResult> {
  if (gateway?.createCheckout) {
    const tenant = await readTenantRow(tenantId);
    const session = await gateway.createCheckout(tenant, planId);
    return { status: "redirect", url: session.url };
  }
  return { status: "gateway_pending", message: GATEWAY_PENDING_MESSAGE, requestedPlan: planId };
}
