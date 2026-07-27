/**
 * SPEC §11.5 — server-side entitlement reads. These are the PURE, unbypassable
 * checks the enforcement middleware (requirePlan / requireWithinLimit) wraps on
 * the admin APIs. Every check reads the tenant's plan from the DB inside
 * withTenant (RLS-bound) — it NEVER trusts a client-sent plan. A plan value the
 * config doesn't recognize fails closed to the most-restrictive plan (getPlan).
 *
 * Two families:
 *   - checkEntitlement(tenantId, feature)          → boolean feature/channel/integration gate
 *   - checkWithinLimit(tenantId, limitKey, counter) → numeric-cap gate (products, channels, …)
 * plus the count helpers the limit gate uses by default, and small plan-state
 * readers the Billing page / console consume.
 */
import { withTenant } from "@chaty/db";
import { activeConnectionCount } from "../channels/connections";
import { drizzleOperators } from "../products/operators";
import {
  getPlan,
  planAllows,
  planLimit,
  type Plan,
  type PlanFeatureKey,
  type PlanId,
  type PlanLimitKey,
} from "./config";

// ---------------------------------------------------------------------------
// Plan-state readers
// ---------------------------------------------------------------------------

/** The subscription columns on tenants (§11.5) surfaced to callers. */
export interface TenantPlanState {
  /** Normalized plan id (unknown DB values fold to 'trial' — fail-closed). */
  plan: PlanId;
  /** Raw stored value (usually === plan; differs only if the DB holds a bad id). */
  planRaw: string;
  /** External gateway subscription id, or null until a gateway is wired. */
  subscriptionId: string | null;
  /** active | past_due | canceled | trialing. */
  subscriptionStatus: string;
  /** When the current period / trial ends, or null. */
  planPeriodEnd: Date | null;
  /** 'YYYY-MM' whose allowance was granted, or null. */
  allowanceGrantedPeriod: string | null;
  /** Resolved plan config (features, limits, allowance, …). */
  config: Plan;
}

interface TenantPlanRow {
  plan: string | null;
  subscription_id: string | null;
  subscription_status: string | null;
  plan_period_end: Date | string | null;
  allowance_granted_period: string | null;
}

function toDate(value: Date | string | null): Date | null {
  if (value === null) return null;
  return value instanceof Date ? value : new Date(value);
}

/**
 * Read the full plan/subscription state for a tenant. One withTenant read.
 * Used by the Billing page (§15.2) and the platform console (§15.4); the
 * enforcement middleware layers its own status/expiry policy on top of this.
 */
export async function getTenantPlanState(tenantId: string): Promise<TenantPlanState> {
  const { sql } = drizzleOperators();
  return withTenant(tenantId, async (tx) => {
    const res = await tx.execute(sql`
      select plan, subscription_id, subscription_status, plan_period_end,
             allowance_granted_period
        from tenants where id = ${tenantId}`);
    const row = res.rows[0] as TenantPlanRow | undefined;
    const planRaw = row?.plan ?? "trial";
    const config = getPlan(planRaw);
    return {
      plan: config.id,
      planRaw,
      subscriptionId: row?.subscription_id ?? null,
      subscriptionStatus: row?.subscription_status ?? "active",
      planPeriodEnd: toDate(row?.plan_period_end ?? null),
      allowanceGrantedPeriod: row?.allowance_granted_period ?? null,
      config,
    };
  });
}

/** The tenant's normalized current plan id (fail-closed). One withTenant read. */
export async function getTenantPlan(tenantId: string): Promise<PlanId> {
  return (await getTenantPlanState(tenantId)).plan;
}

// ---------------------------------------------------------------------------
// Entitlement checks
// ---------------------------------------------------------------------------

export interface EntitlementResult {
  allowed: boolean;
  /** The plan the decision was made against (normalized). */
  plan: PlanId;
  /** Present only when denied — a short machine/human reason. */
  reason?: string;
}

/**
 * Is `feature` (a channel:/integration:/boolean feature key) available on the
 * tenant's current plan? Server-side, RLS-bound, unbypassable — the plan comes
 * from the DB, never the client. The enforcement layer maps `allowed:false` to
 * a 402/403 with an upgrade hint.
 */
export async function checkEntitlement(
  tenantId: string,
  feature: PlanFeatureKey,
): Promise<EntitlementResult> {
  const plan = await getTenantPlan(tenantId);
  const allowed = planAllows(plan, feature);
  return allowed
    ? { allowed, plan }
    : { allowed, plan, reason: `feature '${feature}' is not available on the '${plan}' plan` };
}

export interface LimitResult {
  /**
   * true iff there is headroom to add AT LEAST ONE more of this resource
   * (current < limit). Call this BEFORE the insert — it is a create gate, not a
   * status readout. limit 0 always denies.
   */
  allowed: boolean;
  /** The plan's numeric cap for this key. */
  limit: number;
  /** The current count used for the decision. */
  current: number;
  plan: PlanId;
  reason?: string;
}

/**
 * A limit's current usage: a precomputed number, or a function that computes it
 * (given the tenant id). Undefined → the DEFAULT_LIMIT_COUNTERS entry for the key.
 */
export type LimitCounter = number | ((tenantId: string) => Promise<number>);

/**
 * Is the tenant within its plan's `limitKey` cap, WITH ROOM FOR ONE MORE
 * (current < limit)? Reads the plan (one withTenant), resolves `current` from
 * the passed number/counter or the default counter for the key, and compares.
 *
 * For a BULK add of N, the caller uses the returned `limit`/`current` to decide
 * (current + N <= limit) rather than calling this once per row.
 */
export async function checkWithinLimit(
  tenantId: string,
  limitKey: PlanLimitKey,
  counter?: LimitCounter,
): Promise<LimitResult> {
  const plan = await getTenantPlan(tenantId);
  const limit = planLimit(plan, limitKey);
  const current =
    typeof counter === "number"
      ? counter
      : await (counter ?? DEFAULT_LIMIT_COUNTERS[limitKey])(tenantId);
  const allowed = current < limit;
  return allowed
    ? { allowed, limit, current, plan }
    : {
        allowed,
        limit,
        current,
        plan,
        reason: `'${limitKey}' limit reached (${current}/${limit}) on the '${plan}' plan`,
      };
}

// ---------------------------------------------------------------------------
// Count helpers — one withTenant COUNT each (RLS-scoped)
// ---------------------------------------------------------------------------

async function countRows(tenantId: string, table: string): Promise<number> {
  const { sql } = drizzleOperators();
  return withTenant(tenantId, async (tx) => {
    // RLS already scopes to the tenant; the tenant_id predicate is the §3
    // belt-and-suspenders. `table` is a fixed internal identifier (never user
    // input) injected via sql.raw; tenantId is a BOUND parameter.
    const res = await tx.execute(
      sql`select count(*)::int as n from ${sql.raw(table)} where tenant_id = ${tenantId}`,
    );
    return Number((res.rows[0] as { n: number | string } | undefined)?.n ?? 0);
  });
}

/**
 * Connected channels for `maxChannels` (SP1 fix, 2026-07-27): delegates to
 * activeConnectionCount so this counts only LIVE rows — active |
 * pending_review | needs_reauth. `disabled`/`failed` rows are terminal and
 * must NOT occupy quota forever. Previously this counted EVERY channel_connections row
 * regardless of status (countRows unfiltered) — a live lockout bug: a tenant
 * who disconnected+reconnected enough times could never connect again even
 * with free slots (SP1 design §1/§3). The always-on widget is not a
 * channel_connections row at all, so it never counted either way.
 */
export async function countChannels(tenantId: string): Promise<number> {
  return activeConnectionCount(tenantId);
}

/** Store catalog connections = catalog_connections rows. */
export async function countCatalogConnections(tenantId: string): Promise<number> {
  return countRows(tenantId, "catalog_connections");
}

/** Catalog size = products rows (active AND inactive both occupy a row). */
export async function countProducts(tenantId: string): Promise<number> {
  return countRows(tenantId, "products");
}

/** Team seats = tenant_members rows. */
export async function countTeamSeats(tenantId: string): Promise<number> {
  return countRows(tenantId, "tenant_members");
}

/**
 * Default usage counter per limit key — used by checkWithinLimit when the
 * caller doesn't pass its own count. The enforcement middleware can override
 * (e.g. to count only active channels) by passing a custom counter.
 */
export const DEFAULT_LIMIT_COUNTERS: Record<
  PlanLimitKey,
  (tenantId: string) => Promise<number>
> = {
  maxChannels: countChannels,
  maxCatalogConnections: countCatalogConnections,
  maxProducts: countProducts,
  maxTeamSeats: countTeamSeats,
};
