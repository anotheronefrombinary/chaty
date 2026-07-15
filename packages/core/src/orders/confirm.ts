/**
 * `create_order` — phase two of the two-phase order flow (SPEC §11.3 / audit M4).
 *
 * Verifies + CONSUMES the confirmation token and inserts the order in ONE
 * transaction, so the four guarantees hold structurally:
 *
 *   1. Tamper-proof   — the HMAC is verified before the payload is trusted.
 *   2. Turn boundary  — the order is written only if a customer message arrived
 *                       AFTER the preview (the model cannot preview + insert in
 *                       one breath; the "explicit yes" cannot be skipped).
 *   3. Replay-proof   — a single `UPDATE ... WHERE consumed_at IS NULL RETURNING`
 *                       is the gate: a looping model that re-sends the token
 *                       updates 0 rows the second time → no duplicate order.
 *   4. Fresh pricing  — the lines are re-resolved against the CURRENT catalog and
 *                       re-hashed; if a price/variant/currency moved since
 *                       preview, the hash no longer matches → reject, re-preview.
 *
 * A model-supplied variant_id or price cannot enter: the token carries only
 * server-resolved lines, and every price is recomputed here.
 */
import {
  conversations,
  messages,
  orderConfirmTokens,
  withTenant,
} from "@chaty/db";
import { drizzleOperators } from "../products/operators";
import type { Adjustment } from "../pricing";
import { insertOrderTx, type OrderItemRecord } from "./service";
import { reResolveByVariantId, type TokenLine } from "./resolve";
import { priceAndPromote } from "./promote";
import { computePayloadHash, verifyConfirmationToken } from "./token";
import type { ConfirmRejectReason } from "./errors";

export type ConfirmOrderResult =
  | {
      ok: true;
      orderId: string;
      status: "new";
      /** POST-adjustment grand total (§2), equal to preview's */
      total: string;
      currency: string;
      /** the §2 itemization persisted on the order + fed to OrderPlacedEvent */
      adjustments: Adjustment[];
    }
  | { ok: false; reason: ConfirmRejectReason };

function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}

/**
 * Consume a confirmation token and place the order. `conversationId` is the
 * conversation the CURRENT turn belongs to — the token must be bound to it, and
 * the turn-boundary check runs against its messages.
 */
export async function confirmOrder(
  tenantId: string,
  conversationId: string,
  token: string,
): Promise<ConfirmOrderResult> {
  const verified = verifyConfirmationToken(token);
  if (!verified.ok) return { ok: false, reason: "invalid_token" };
  const payload = verified.payload;

  // Binding: a token minted for another tenant/conversation is never valid here
  // (one loop, many conversations — staff of A must not confirm B's order).
  if (payload.tenantId !== tenantId || payload.conversationId !== conversationId) {
    return { ok: false, reason: "invalid_token" };
  }
  if (nowSec() >= payload.exp) return { ok: false, reason: "expired" };

  return withTenant(tenantId, async (tx): Promise<ConfirmOrderResult> => {
    const { and, eq, gt, isNull, sql } = drizzleOperators(tx);

    // Load the nonce row (tenant-scoped; RLS + explicit predicate).
    const rows = await tx
      .select()
      .from(orderConfirmTokens)
      .where(
        and(
          eq(orderConfirmTokens.tokenId, payload.tokenId),
          eq(orderConfirmTokens.tenantId, tenantId),
        ),
      )
      .limit(1);
    const row = rows[0];
    if (!row || row.conversationId !== conversationId) {
      return { ok: false, reason: "invalid_token" };
    }
    if (row.consumedAt !== null) return { ok: false, reason: "already_used" };

    // (2) Turn boundary: a customer message must have arrived AFTER the preview.
    // preview's row.created_at post-dates the current turn's user message when
    // preview and create are attempted in the same turn, so same-turn create
    // finds no later user message and is refused.
    const laterUser = await tx
      .select({ id: messages.id })
      .from(messages)
      .where(
        and(
          eq(messages.tenantId, tenantId),
          eq(messages.conversationId, conversationId),
          eq(messages.role, "user"),
          gt(messages.createdAt, row.createdAt),
        ),
      )
      .limit(1);
    if (laterUser.length === 0) return { ok: false, reason: "not_confirmed" };

    // (4) Re-resolve against the CURRENT catalog, RE-PRICE through the SAME §2
    // engine preview used (shared priceAndPromote, ON THIS tx — one connection,
    // one snapshot for re-resolve + promotions + consume + insert), then re-hash.
    const now = new Date();
    const tokenLines: TokenLine[] = payload.lines.map((l) => ({
      productId: l.productId,
      variantId: l.variantId,
      qty: l.qty,
    }));
    const fresh = await reResolveByVariantId(tx, tenantId, tokenLines, now);
    if (!fresh.ok) {
      return { ok: false, reason: fresh.reason === "mixed_currency" ? "mixed_currency" : "changed" };
    }
    const promoteOpts: { couponCode?: string; now: Date } = { now };
    if (payload.couponCode !== null) promoteOpts.couponCode = payload.couponCode;
    const repriced = await priceAndPromote(tx, tenantId, fresh.lines, promoteOpts);
    if (repriced === null) return { ok: false, reason: "changed" }; // fail closed
    const freshHash = computePayloadHash(
      repriced.lines,
      repriced.total,
      repriced.currency,
      payload.exp,
      payload.couponCode,
    );
    if (freshHash !== row.payloadHash) {
      // catalog/promotion moved (price/variant/currency/discount) OR a tampered
      // token that slipped the MAC — either way the previewed order no longer holds.
      return { ok: false, reason: "changed" };
    }

    // (3) Atomic single-use consume — the replay gate. 0 rows ⇒ already consumed
    // (a racing/looping create) or just expired.
    const consumed = await tx
      .update(orderConfirmTokens)
      .set({ consumedAt: sql`now()` })
      .where(
        and(
          eq(orderConfirmTokens.tokenId, payload.tokenId),
          eq(orderConfirmTokens.tenantId, tenantId),
          isNull(orderConfirmTokens.consumedAt),
          sql`${orderConfirmTokens.expiresAt} > now()`,
        ),
      )
      .returning({ tokenId: orderConfirmTokens.tokenId });
    if (consumed.length === 0) return { ok: false, reason: "already_used" };

    // Link the order to the conversation's end_user for the CRM/GDPR paths.
    const convRows = await tx
      .select({ endUserId: conversations.endUserId })
      .from(conversations)
      .where(and(eq(conversations.id, conversationId), eq(conversations.tenantId, tenantId)))
      .limit(1);
    const endUserId = convRows[0]?.endUserId ?? null;

    const items: OrderItemRecord[] = repriced.lines.map((l) => ({
      variant_id: l.variantId,
      name: l.name,
      option_values: l.options,
      qty: l.qty,
      unit_price: l.unitPrice,
    }));

    const order = await insertOrderTx(tx, tenantId, {
      conversationId,
      endUserId,
      status: "new",
      source: "agent",
      items,
      total: repriced.total,
      currency: repriced.currency,
      contact: payload.contact,
      actor: { via: "agent" },
      adjustments: repriced.adjustments,
      couponCode: repriced.couponCode,
    });

    return {
      ok: true,
      orderId: order.id,
      status: "new",
      total: repriced.total,
      currency: repriced.currency,
      adjustments: repriced.adjustments,
    };
  });
}
