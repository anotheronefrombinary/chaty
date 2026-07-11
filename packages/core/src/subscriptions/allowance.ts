/**
 * SPEC §11.5 — the monthly credit ALLOWANCE that each plan includes. Rides the
 * existing credit ledger (§5.2): the allowance is a positive ledger delta plus a
 * cached-balance bump, kept in lock-step in one transaction — identical shape to
 * grantCredits, inlined here so the per-period idempotency marker, the ledger
 * row, and the balance bump all commit together (exactly-once per calendar
 * month). It is a reason='adjustment' row with ref='allowance:YYYY-MM', so it is
 * traceable yet invisible to the §14.7 "credits purchased" revenue math (an
 * allowance is not revenue).
 *
 * Idempotency (§11.5): tenants.allowance_granted_period is the marker. A grant
 * is CLAIMED by atomically moving that column to the current period in a single
 * UPDATE … WHERE allowance_granted_period IS DISTINCT FROM $period; concurrent
 * callers serialize on the row and exactly one wins, so a tenant is credited at
 * most once per month even under a racing sweep.
 */
import { getAppDb, withTenant } from "@chaty/db";
import { z } from "zod";
import { drizzleOperators } from "../products/operators";
import { getPlan, planAllowance, type PlanId } from "../plans/config";

/** UTC 'YYYY-MM' for `now` — the allowance idempotency period. */
export function currentPeriod(now: Date = new Date()): string {
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, "0");
  return `${y}-${m}`;
}

export interface GrantAllowanceResult {
  /** true iff credits were granted on THIS call (false = idempotent/ineligible no-op). */
  granted: boolean;
  /** The period this call targeted, 'YYYY-MM'. */
  period: string;
  /** The tenant's normalized plan. */
  plan: PlanId;
  /** Credits granted this call (0 on a no-op). */
  credits: number;
  /** Cached balance after the call (unchanged on a no-op). */
  balance: number;
  /** Present on a no-op: why nothing was granted. */
  reason?: string;
}

interface TenantAllowanceRow {
  plan: string | null;
  credit_balance: number | string | null;
  allowance_granted_period: string | null;
  subscription_status: string | null;
  plan_period_end: Date | string | null;
}

function skipReason(row: TenantAllowanceRow | undefined, period: string, now: Date): string {
  if (!row) return "tenant_not_found";
  if (row.allowance_granted_period === period) return "already_granted";
  const status = String(row.subscription_status ?? "");
  if (status !== "active" && status !== "trialing") return "subscription_inactive";
  const ppe = row.plan_period_end ? new Date(row.plan_period_end) : null;
  if (String(row.plan ?? "") === "trial" && ppe && ppe < now) return "trial_expired";
  return "already_granted";
}

/**
 * Idempotently grant the tenant's plan allowance for the current period.
 *
 * Eligibility (all enforced atomically in the claim UPDATE):
 *   - not already granted this period (marker distinct from current period),
 *   - subscription_status in {active, trialing},
 *   - not an EXPIRED trial (plan='trial' AND plan_period_end < now).
 * A plan with a 0 allowance still claims the period (marks it processed) but
 * writes no ledger row.
 */
export async function grantMonthlyAllowance(
  tenantId: string,
  opts: { now?: Date } = {},
): Promise<GrantAllowanceResult> {
  const now = opts.now ?? new Date();
  const period = currentPeriod(now);
  const nowIso = now.toISOString();
  const { sql } = drizzleOperators();

  return withTenant(tenantId, async (tx) => {
    // Atomic claim + eligibility gate. Row-locks the tenant; only one racing
    // caller can move the marker forward for this period.
    const claim = await tx.execute(sql`
      update tenants
         set allowance_granted_period = ${period}
       where id = ${tenantId}
         and allowance_granted_period is distinct from ${period}
         and subscription_status in ('active', 'trialing')
         and not (plan = 'trial' and plan_period_end is not null and plan_period_end < ${nowIso}::timestamptz)
      returning plan, credit_balance`);

    if (claim.rows.length === 0) {
      const cur = await tx.execute(sql`
        select plan, credit_balance, allowance_granted_period, subscription_status,
               plan_period_end
          from tenants where id = ${tenantId}`);
      const row = cur.rows[0] as TenantAllowanceRow | undefined;
      const plan = getPlan(String(row?.plan ?? "trial")).id;
      return {
        granted: false,
        period,
        plan,
        credits: 0,
        balance: Number(row?.credit_balance ?? 0),
        reason: skipReason(row, period, now),
      };
    }

    const claimed = claim.rows[0] as { plan: string; credit_balance: number | string };
    const plan = getPlan(String(claimed.plan)).id;
    const credits = planAllowance(plan);
    if (credits <= 0) {
      // Period claimed (won't re-run this month), but there is nothing to credit.
      return {
        granted: false,
        period,
        plan,
        credits: 0,
        balance: Number(claimed.credit_balance ?? 0),
        reason: "no_allowance",
      };
    }

    // Ledger row + balance bump, SAME transaction as the marker claim. reason
    // 'adjustment' (compatible with the §14.7 reconciliation/usage math);
    // ref 'allowance:YYYY-MM' makes allowance grants queryable.
    await tx.execute(sql`
      insert into credit_ledger (tenant_id, delta, reason, ref)
      values (${tenantId}, ${credits}, 'adjustment', ${`allowance:${period}`})`);
    const bumped = await tx.execute(sql`
      update tenants set credit_balance = credit_balance + ${credits}
       where id = ${tenantId}
      returning credit_balance`);
    const balance = Number(
      (bumped.rows[0] as { credit_balance: number | string } | undefined)?.credit_balance ?? 0,
    );
    return { granted: true, period, plan, credits, balance };
  });
}

const limitSchema = z.number().int().positive().max(100_000).optional();

export interface GrantAllowancesDueResult {
  /** The period swept, 'YYYY-MM'. */
  period: string;
  /** Eligible tenants attempted (config allowance > 0, passed the DB eligibility filter). */
  processed: number;
  /** Tenants actually credited this run. */
  granted: number;
}

/**
 * Worker-cron sweep (SPEC §11.5): grant the monthly allowance to every eligible
 * tenant that hasn't received it this period. Idempotent — safe to run daily; a
 * tenant already credited this month is skipped by grantMonthlyAllowance.
 *
 * DISCOVERY reads the tenants ROOT (no RLS — @chaty/db explicitly sanctions
 * direct getAppDb reads of tenants, e.g. the widget public-key lookup), ids +
 * plan only. No tenant business data is read cross-tenant; each grant runs
 * inside its own withTenant. `limit` caps how many candidates a single run
 * discovers (for chunked sweeps).
 */
export async function grantAllowancesDue(
  opts: { now?: Date; limit?: number } = {},
): Promise<GrantAllowancesDueResult> {
  const now = opts.now ?? new Date();
  const period = currentPeriod(now);
  const nowIso = now.toISOString();
  const limit = limitSchema.parse(opts.limit);
  const { sql } = drizzleOperators();

  const base = sql`
    select id::text as id, plan
      from tenants
     where allowance_granted_period is distinct from ${period}
       and subscription_status in ('active', 'trialing')
       and not (plan = 'trial' and plan_period_end is not null and plan_period_end < ${nowIso}::timestamptz)
     order by created_at asc`;
  const query = limit === undefined ? base : sql`${base} limit ${limit}`;
  const res = await getAppDb().execute(query);

  const rows = res.rows as Array<{ id: string; plan: string }>;
  // Only tenants whose plan actually carries an allowance are worth granting.
  const candidates = rows.filter((r) => planAllowance(getPlan(r.plan).id) > 0);

  let granted = 0;
  for (const candidate of candidates) {
    const result = await grantMonthlyAllowance(candidate.id, { now });
    if (result.granted) granted += 1;
  }
  return { period, processed: candidates.length, granted };
}
