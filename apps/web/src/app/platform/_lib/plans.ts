/**
 * Plan-console data reads (SPEC §11.5 / §14.7 / §15.4) — the real subscription
 * columns the tenants table + tenant detail render on top of the existing
 * usage/margin metrics.
 *
 * SOURCES: the plan/subscription state lives on the `tenants` row (plan,
 * subscription_status, plan_period_end, allowance_granted_period — added in
 * phase 4). The per-tenant plan-change AUDIT lives in `plan_events` (tenant-owned,
 * RLS). What a plan MEANS (label, allowance, limits) is the @chaty/core PLANS
 * config, never the DB.
 *
 * ROLE: the cross-tenant list is a platform aggregate → dangerouslyCrossTenantDb
 * (ops pool, the sanctioned platform-analytics path, same as metrics.ts). The
 * single-tenant plan_events read goes through withTenant(tenantId) like every
 * other tenant-scoped read. Pure helpers (distribution / roll-up / trial flags)
 * are DB-free and unit-tested.
 */
import { dangerouslyCrossTenantDb, withTenant } from "@chaty/db";
import { drizzleOperators, getPlan, PLAN_IDS, type PlanId } from "@chaty/core";

/**
 * A trialing tenant whose trial ends within this many days is flagged
 * "trial ending" on the console (the churn/trial-ending flag, §15.4). PLACEHOLDER
 * threshold — a launch-tuning knob living in this one place.
 */
export const TRIAL_ENDING_DAYS = 3;

// ---------------------------------------------------------------------------
// Pure helpers (no DB).
// ---------------------------------------------------------------------------

export interface TrialFlags {
  /** trial plan, still trialing, ending within TRIAL_ENDING_DAYS (and not past). */
  trialEnding: boolean;
  /** trial plan whose plan_period_end is already in the past. */
  trialExpired: boolean;
}

/**
 * The trial churn signal from the plan + status + period end. Only meaningful
 * for the 'trial' plan; every paid plan returns both false. An expired trial is
 * NOT also "ending" (the two flags are mutually exclusive).
 */
export function trialFlags(
  plan: PlanId,
  planPeriodEnd: Date | null,
  now: Date = new Date(),
): TrialFlags {
  if (plan !== "trial" || !planPeriodEnd) {
    return { trialEnding: false, trialExpired: false };
  }
  const end = planPeriodEnd.getTime();
  if (end < now.getTime()) return { trialEnding: false, trialExpired: true };
  const windowEnd = now.getTime() + TRIAL_ENDING_DAYS * 86_400_000;
  return { trialEnding: end <= windowEnd, trialExpired: false };
}

/** Per-plan tenant counts across the whole fleet (§15.4 plan distribution). */
export function planDistribution(rows: Iterable<{ plan: PlanId }>): Record<PlanId, number> {
  const counts = Object.fromEntries(PLAN_IDS.map((p) => [p, 0])) as Record<PlanId, number>;
  for (const r of rows) counts[r.plan] += 1;
  return counts;
}

export interface PlanRollup {
  plan: PlanId;
  label: string;
  tenants: number;
  /** Summed estimated margin (credit revenue − cost_usd) across the plan's tenants. */
  marginUsd: number;
}

/**
 * Plan distribution WITH aggregated margin — the §14.7 "margin per tenant"
 * rolled up by plan (margin-by-plan). Always returns one entry per PLAN_ID in
 * the upgrade-ladder order, so the console renders a stable set of cards.
 */
export function rollupByPlan(
  items: Iterable<{ plan: PlanId; marginUsd: number }>,
): PlanRollup[] {
  const by = new Map<PlanId, PlanRollup>(
    PLAN_IDS.map((p) => [p, { plan: p, label: getPlan(p).label, tenants: 0, marginUsd: 0 }]),
  );
  for (const it of items) {
    const r = by.get(it.plan);
    if (!r) continue;
    r.tenants += 1;
    r.marginUsd += it.marginUsd;
  }
  return PLAN_IDS.map((p) => by.get(p)!);
}

// ---------------------------------------------------------------------------
// Cross-tenant plan state (list).
// ---------------------------------------------------------------------------

export interface TenantPlanRow {
  tenantId: string;
  /** Normalized plan id (unknown DB values fold to 'trial' — fail-closed). */
  plan: PlanId;
  /** Raw stored value (differs from `plan` only if the DB holds a bad id). */
  planRaw: string;
  /** active | past_due | canceled | trialing. */
  subscriptionStatus: string;
  /** ISO string, or null. */
  planPeriodEnd: string | null;
  /** 'YYYY-MM' whose allowance was granted, or null. */
  allowanceGrantedPeriod: string | null;
  trialEnding: boolean;
  trialExpired: boolean;
}

type PlanSqlRow = {
  id: string;
  plan: string | null;
  subscription_status: string | null;
  plan_period_end: Date | string | null;
  allowance_granted_period: string | null;
};

function toDate(value: Date | string | null): Date | null {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value : new Date(value);
}

function toPlanRow(r: PlanSqlRow, now: Date): TenantPlanRow {
  const planRaw = r.plan ?? "trial";
  const plan = getPlan(planRaw).id;
  const periodEnd = toDate(r.plan_period_end ?? null);
  const flags = trialFlags(plan, periodEnd, now);
  return {
    tenantId: r.id,
    plan,
    planRaw,
    subscriptionStatus: r.subscription_status ?? "active",
    planPeriodEnd: periodEnd ? periodEnd.toISOString() : null,
    allowanceGrantedPeriod: r.allowance_granted_period ?? null,
    trialEnding: flags.trialEnding,
    trialExpired: flags.trialExpired,
  };
}

/**
 * Every tenant's plan/subscription state, keyed by tenant id — the plan column,
 * trial flags, and distribution source for the console table. Cross-tenant
 * aggregate → ops pool (callers must have passed requirePlatformAdmin already).
 * Reads only plan metadata (no customer business data).
 */
export async function listTenantPlanStates(
  now: Date = new Date(),
): Promise<Map<string, TenantPlanRow>> {
  const { sql } = drizzleOperators();
  const res = await dangerouslyCrossTenantDb().execute<PlanSqlRow>(sql`
    select id::text as id, plan, subscription_status, plan_period_end,
           allowance_granted_period
      from tenants`);
  const map = new Map<string, TenantPlanRow>();
  for (const r of res.rows as PlanSqlRow[]) map.set(r.id, toPlanRow(r, now));
  return map;
}

// ---------------------------------------------------------------------------
// Per-tenant plan-change history (plan_events).
// ---------------------------------------------------------------------------

export interface PlanEventRow {
  id: string;
  fromPlan: string | null;
  toPlan: string;
  actor: string;
  reason: string | null;
  createdAt: string;
}

type PlanEventSqlRow = {
  id: string;
  from_plan: string | null;
  to_plan: string;
  actor: string;
  reason: string | null;
  created_at: Date | string;
};

/**
 * The tenant's plan-change audit trail, newest first. withTenant(tenantId) —
 * plan_events is tenant-owned + RLS-forced, so the read is scoped to that
 * tenant. plan_events holds no customer PII (from/to plan, actor, reason), so
 * unlike the deep conversation inspection it needs no active impersonation.
 */
export async function getPlanEvents(
  tenantId: string,
  limit = 50,
): Promise<PlanEventRow[]> {
  const { sql } = drizzleOperators();
  return withTenant(tenantId, async (tx) => {
    const res = await tx.execute<PlanEventSqlRow>(sql`
      select id::text as id, from_plan, to_plan, actor, reason, created_at
        from plan_events
       where tenant_id = ${tenantId}
       order by created_at desc, id desc
       limit ${limit}`);
    return (res.rows as PlanEventSqlRow[]).map((r) => ({
      id: r.id,
      fromPlan: r.from_plan,
      toPlan: r.to_plan,
      actor: r.actor,
      reason: r.reason,
      createdAt: (r.created_at instanceof Date
        ? r.created_at
        : new Date(r.created_at)
      ).toISOString(),
    }));
  });
}
