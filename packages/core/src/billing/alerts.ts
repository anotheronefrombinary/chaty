/**
 * Low-credit owner alert thresholds (SPEC §5.5).
 *
 * §5.5 promises the owner two heads-ups from the reservation path: a
 * kind:'threshold' alert as the balance crosses BELOW 10% of their recent
 * top-up, and a kind:'zero' alert at 0. The zero alert already fires from the
 * chat handler; this module supplies the domain logic for the 10% mark:
 *
 *   - the BASELINE — the tenant's most recent positive top-up (a `purchase`, or
 *     the `adjustment` rows the §11.5 allowance sweep and manual grants write),
 *     i.e. what a "full tank" looks like for this tenant, and
 *   - the CROSSING test — a reservation decrements the balance by exactly 1, so
 *     the balance CROSSES below the 10% water-mark on the single reply that
 *     lands one credit under it. Firing only on that crossing (throttled 1/day
 *     by the handler) makes the alert a one-shot per top-up cycle, not a nag on
 *     every sub-threshold reply.
 *
 * Money is integer credits end-to-end (§3) — no floats on balances.
 */
import { withTenant } from "@chaty/db";
import { drizzleOperators } from "../products/operators";

/** §5.5 low-water mark: 10% of the tenant's recent purchase/allowance baseline. */
export const LOW_CREDIT_THRESHOLD_RATIO = 0.1;

/**
 * The tenant's recent purchase/allowance baseline: the delta of the most recent
 * positive credit grant (reason `purchase` or `adjustment` — allowance sweeps
 * and manual top-ups are `adjustment`, §11.5). Returns 0 when the tenant has
 * never been topped up (then no threshold alert can fire — the zero alert still
 * does). RLS-scoped through withTenant.
 */
export async function getLowCreditBaseline(tenantId: string): Promise<number> {
  const { sql } = drizzleOperators();
  return withTenant(tenantId, async (tx) => {
    const res = await tx.execute(sql`
      select delta
        from credit_ledger
       where tenant_id = ${tenantId}
         and delta > 0
         and reason in ('purchase', 'adjustment')
       order by created_at desc, id desc
       limit 1`);
    const row = res.rows[0] as { delta: number | string } | undefined;
    const delta = Number(row?.delta ?? 0);
    return Number.isFinite(delta) && delta > 0 ? delta : 0;
  });
}

/** The absolute 10% low-water mark (integer credits) for a baseline. 0 → disabled. */
export function lowCreditThreshold(baseline: number): number {
  if (!Number.isFinite(baseline) || baseline <= 0) return 0;
  return Math.floor(baseline * LOW_CREDIT_THRESHOLD_RATIO);
}

/**
 * Did THIS reservation cross the balance below the 10% mark? A reservation
 * spends exactly one credit, so the crossing reply is the one that lands at
 * `threshold - 1` (its pre-reservation balance was at/above the threshold).
 * balanceAfter <= 0 is never a threshold crossing — the zero-balance path owns
 * that (kind:'zero'), so the two alerts never double-fire on the same reply.
 */
export function lowCreditThresholdCrossed(balanceAfter: number, baseline: number): boolean {
  const threshold = lowCreditThreshold(baseline);
  if (threshold <= 0) return false;
  if (balanceAfter <= 0) return false;
  return balanceAfter < threshold && balanceAfter + 1 >= threshold;
}

/**
 * Convenience for the reservation path: load the tenant's baseline and report
 * whether this post-reservation balance just crossed the 10% mark. One indexed
 * ledger lookup; call only after a successful, non-zero reservation.
 */
export async function crossedLowCreditThreshold(
  tenantId: string,
  balanceAfter: number,
): Promise<boolean> {
  if (balanceAfter <= 0) return false;
  const baseline = await getLowCreditBaseline(tenantId);
  return lowCreditThresholdCrossed(balanceAfter, baseline);
}
