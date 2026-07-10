/**
 * Atomic credit reservation + compensating refund (SPEC §4, §5.3).
 *
 * Reservation, NOT check-then-deduct: the gate and the decrement are ONE
 * statement — `update tenants set credit_balance = credit_balance - 1 where id =
 * $t and credit_balance > 0 returning …`. Two concurrent requests can never both
 * pass on the last credit, and the balance can never go negative. The -1
 * ai_reply ledger row (ref = replyId) is written in the SAME transaction, so the
 * ledger and the cached balance move together.
 *
 * The refund is the compensator for a reply that never landed (model error /
 * abort): a +1 refund ledger row (same ref) and balance++ in one transaction.
 * A reply the customer actually saw is always billed — the handler refunds ONLY
 * when runAgent rejects, never after it resolves.
 *
 * Both run through withTenant: `tenants` is the tenant root (no RLS — chaty_app
 * may UPDATE it), and credit_ledger is tenant-owned (the GUC scopes the INSERT).
 */
import { creditLedger, withTenant } from "@chaty/db";
import { drizzleOperators } from "@chaty/core";

export interface ReserveResult {
  /** True when a credit was reserved (balance was > 0). */
  reserved: boolean;
  /** Balance AFTER a successful reservation; null when nothing was reserved. */
  balance: number | null;
}

/**
 * Atomically reserve one credit for `tenantId`, tagging the ledger row with
 * `replyId`. Returns { reserved:false } when the balance is already 0 — the
 * caller then serves the offline fallback and (throttled) notifies the owner.
 */
export async function reserveCredit(tenantId: string, replyId: string): Promise<ReserveResult> {
  const { sql } = drizzleOperators();
  return withTenant(tenantId, async (tx) => {
    const res = await tx.execute(sql`
      update tenants set credit_balance = credit_balance - 1
      where id = ${tenantId} and credit_balance > 0
      returning credit_balance`);
    const rows = res.rows as Array<{ credit_balance: number | string }>;
    if (rows.length === 0) return { reserved: false, balance: null };
    await tx.insert(creditLedger).values({
      tenantId,
      delta: -1,
      reason: "ai_reply",
      ref: replyId,
    });
    return { reserved: true, balance: Number(rows[0]?.credit_balance ?? 0) };
  });
}

/**
 * Compensate a reservation whose reply never landed: +1 refund ledger row (same
 * ref) and balance++. Idempotency is the caller's concern — the handler refunds
 * exactly once, in the model-error catch. Best-effort by contract: it throws
 * only on a genuine DB failure, which the caller logs.
 */
export async function refundCredit(tenantId: string, replyId: string): Promise<void> {
  const { sql } = drizzleOperators();
  await withTenant(tenantId, async (tx) => {
    await tx.insert(creditLedger).values({
      tenantId,
      delta: 1,
      reason: "refund",
      ref: replyId,
    });
    await tx.execute(sql`
      update tenants set credit_balance = credit_balance + 1
      where id = ${tenantId}`);
  });
}
