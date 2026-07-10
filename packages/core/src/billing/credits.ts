/**
 * Credit ledger writes (SPEC §5.2). The ledger is the source of truth;
 * tenants.credit_balance is a cached mirror kept in lock-step inside the same
 * transaction (like the consumption path in apps/web reservation.ts, but the
 * other direction: grants).
 *
 * IDEMPOTENCY (the promise §5.2 makes): a retried Stripe webhook must never
 * double-credit. `grantCredits` inserts the ledger row with
 * `ON CONFLICT (ref) WHERE reason = 'purchase' DO NOTHING` — the exact partial
 * unique index `ledger_purchase_ref` (§3). The cached balance is bumped ONLY
 * when a row was actually inserted, so a duplicate delivery is a true no-op:
 * no second ledger row, no second balance bump. The partial predicate means
 * this is a no-op arbiter for non-purchase reasons (adjustment/refund/expiry
 * refs are not indexed), so a single code path serves them all.
 *
 * Money: deltas and balances are INTEGER credits — no floats, no client-supplied
 * amounts (the caller derives `delta` from CREDIT_PACKS by pack id, §5.1).
 */
import { withTenant } from "@chaty/db";
import { z } from "zod";
import { drizzleOperators } from "../products/operators";

export type GrantReason = "purchase" | "adjustment" | "refund" | "expiry";

const grantInputSchema = z.strictObject({
  /** Signed integer credit delta (purchases/adjustments positive). Nonzero. */
  delta: z.number().int().refine((n) => n !== 0, "delta must be a nonzero integer"),
  reason: z.enum(["purchase", "adjustment", "refund", "expiry"]),
  /**
   * Idempotency key. For `purchase` this is the Stripe session id and the
   * `ledger_purchase_ref` unique index dedupes retries. For other reasons it is
   * free-form (or omitted) and NOT deduped.
   */
  ref: z.string().min(1).max(255).optional(),
});
export type GrantInput = z.input<typeof grantInputSchema>;

export interface GrantResult {
  /** false = idempotent no-op: this purchase ref was already granted. */
  granted: boolean;
  /** Cached balance AFTER the call (the pre-existing balance on a dedup). */
  balance: number;
  /** The delta that was applied (0 when deduped). */
  applied: number;
}

/**
 * Idempotently credit (or debit) a tenant and move the cached balance in the
 * SAME transaction. Returns `{ granted:false }` when a `purchase` ref was
 * already recorded — the caller can safely treat that as success (the first
 * delivery did the work).
 */
export async function grantCredits(
  tenantId: string,
  input: GrantInput,
): Promise<GrantResult> {
  const { delta, reason, ref } = grantInputSchema.parse(input);
  const { sql } = drizzleOperators();

  return withTenant(tenantId, async (tx) => {
    // Insert-or-skip. The partial index `ledger_purchase_ref` (ref WHERE
    // reason='purchase') is the arbiter; a duplicate purchase ref inserts
    // nothing and returns zero rows.
    const inserted = await tx.execute(sql`
      insert into credit_ledger (tenant_id, delta, reason, ref)
      values (${tenantId}, ${delta}, ${reason}, ${ref ?? null})
      on conflict (ref) where reason = 'purchase' do nothing
      returning id`);

    if (inserted.rows.length === 0) {
      // Duplicate purchase — do NOT touch the balance. Report the current one.
      const cur = await tx.execute(sql`
        select credit_balance from tenants where id = ${tenantId}`);
      const balance = Number(
        (cur.rows[0] as { credit_balance: number | string } | undefined)?.credit_balance ?? 0,
      );
      return { granted: false, balance, applied: 0 };
    }

    const bumped = await tx.execute(sql`
      update tenants set credit_balance = credit_balance + ${delta}
      where id = ${tenantId}
      returning credit_balance`);
    const balance = Number(
      (bumped.rows[0] as { credit_balance: number | string } | undefined)?.credit_balance ?? 0,
    );
    return { granted: true, balance, applied: delta };
  });
}

const adjustmentInputSchema = z.strictObject({
  delta: z.number().int().refine((n) => n !== 0, "delta must be a nonzero integer"),
  /** Optional free-form marker (NOT deduped — there is no unique index for adjustments). */
  ref: z.string().min(1).max(255).optional(),
});
export type AdjustmentInput = z.input<typeof adjustmentInputSchema>;

/**
 * Manual credit adjustment (reason='adjustment'). The admin/testing affordance
 * that lets credits be demonstrated and corrected WITHOUT Stripe (the
 * key-gating note in the brief). Owner-gated + flag-gated at the route; the
 * amount is still server-validated here.
 */
export async function grantAdjustment(
  tenantId: string,
  input: AdjustmentInput,
): Promise<GrantResult> {
  const { delta, ref } = adjustmentInputSchema.parse(input);
  return grantCredits(tenantId, { delta, reason: "adjustment", ...(ref ? { ref } : {}) });
}
