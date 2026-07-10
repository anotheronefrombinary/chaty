/**
 * Stripe purchase extraction + settlement (SPEC §5.2), SDK-AGNOSTIC.
 *
 * The Stripe Node SDK lives in apps/web (where signatures are verified); this
 * module never imports it. It works over a minimal structural view of an event
 * (`StripeEventInput`) — the shape both an SDK-parsed `Stripe.Event` and the
 * JSON payload the worker reloads from `webhook_events` satisfy — so the grant
 * logic is shared verbatim by the web route and the worker retry path.
 *
 * Server recomputes money (CLAUDE.md): credits are re-derived from CREDIT_PACKS
 * by `pack_id`, NOT trusted from the client. The `credits` metadata field is
 * only a fallback for a session whose pack id is unknown.
 */
import { z } from "zod";
import { getCreditPack } from "./packs";
import { grantCredits, type GrantResult } from "./credits";
import { updateTenantBudget, type UpdateBudgetOptions, type UpdateBudgetResult } from "./budget";

/** The structural slice of a Stripe event this module reads. */
export interface StripeEventInput {
  id: string;
  type: string;
  data: { object: unknown };
}

/** A resolved, grantable purchase derived from a checkout.session.completed. */
export interface StripePurchase {
  /** Stripe Checkout session id — the idempotency `ref` for the ledger. */
  sessionId: string;
  tenantId: string;
  /** Credits to grant — server-derived from the pack, integer. */
  credits: number;
  packId?: string;
}

const sessionSchema = z.object({
  id: z.string().min(1),
  payment_status: z.string().optional(),
  metadata: z.record(z.string(), z.string()).nullish(),
});

const metadataSchema = z.object({
  tenant_id: z.string().optional(),
  credits: z.string().optional(),
  pack_id: z.string().optional(),
});

/**
 * Resolve a grantable purchase from a verified event, or null when it is not a
 * completed, paid checkout with a valid tenant + derivable credit amount.
 */
export function purchaseFromStripeEvent(event: StripeEventInput): StripePurchase | null {
  if (event.type !== "checkout.session.completed") return null;
  const parsed = sessionSchema.safeParse(event.data.object);
  if (!parsed.success) return null;
  const session = parsed.data;

  // Only credit a truly-SETTLED session — `payment_status`, never `status`
  // (a session can be status:'complete' while payment_status:'unpaid' on
  // asynchronous payment methods, where money has not landed yet).
  // `no_payment_required` covers a 100% coupon. Async flows that settle later
  // arrive as checkout.session.async_payment_succeeded (out of scope for v1's
  // card checkout, which pays immediately).
  const paid =
    session.payment_status === "paid" || session.payment_status === "no_payment_required";
  if (!paid) return null;

  const meta = metadataSchema.safeParse(session.metadata ?? {});
  if (!meta.success) return null;
  const tenant = z.uuid().safeParse(meta.data.tenant_id);
  if (!tenant.success) return null;

  // Server recompute: pack id is authoritative; metadata.credits is a fallback.
  let credits: number | null = null;
  if (meta.data.pack_id) {
    const pack = getCreditPack(meta.data.pack_id);
    if (pack) credits = pack.credits;
  }
  if (credits === null && meta.data.credits) {
    const n = Number(meta.data.credits);
    if (Number.isInteger(n) && n > 0) credits = n;
  }
  if (credits === null || credits <= 0) return null;

  return {
    sessionId: session.id,
    tenantId: tenant.data,
    credits,
    ...(meta.data.pack_id ? { packId: meta.data.pack_id } : {}),
  };
}

export interface SettleResult {
  grant: GrantResult;
  budget: UpdateBudgetResult;
}

/**
 * Grant the purchased credits (idempotent, commits) then ratchet the LiteLLM
 * budget (best-effort, §5.4). Safe to call more than once for the same session:
 * the ledger's purchase-ref unique index makes the second call a no-op, and the
 * budget recompute is naturally idempotent.
 */
export async function settleStripePurchase(
  purchase: StripePurchase,
  budgetOptions?: UpdateBudgetOptions,
): Promise<SettleResult> {
  const grant = await grantCredits(purchase.tenantId, {
    delta: purchase.credits,
    reason: "purchase",
    ref: purchase.sessionId,
  });
  // §5.4: recompute the budget on every purchase. Best-effort — updateTenantBudget
  // never throws; a miss is an ops concern, the credits are already banked.
  const budget = await updateTenantBudget(purchase.tenantId, budgetOptions ?? {});
  return { grant, budget };
}
