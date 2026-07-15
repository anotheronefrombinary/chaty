/**
 * `preview_order` — phase one of the two-phase order flow (SPEC §11.3).
 *
 * Resolves + prices the lines server-side (resolve.ts), then INSERTS a
 * single-use nonce row (order_confirm_tokens, insert-first) and mints the HMAC
 * confirmation token bound to {tenant, conversation, lines, total, currency,
 * expiry, token_id}. Nothing is written to `orders` here — the agent reads the
 * summary back and only `create_order` (confirm.ts), a turn later, inserts.
 */
import { orderConfirmTokens, tenants, withTenant, type TenantTx } from "@chaty/db";
import { drizzleOperators } from "../products/operators";
import type { Adjustment } from "../pricing";
import { cleanContact, previewOrderInputSchema } from "./schemas";
import { resolveByOptions, type LineIssue, type ResolvedLine } from "./resolve";
import { priceAndPromote } from "./promote";
import {
  computePayloadHash,
  mintConfirmationToken,
  type ConfirmTokenPayload,
} from "./token";

/** Default confirmation-token lifetime — short-lived per SPEC §11.3 (30 min). */
export const DEFAULT_CONFIRM_TTL_SEC = 30 * 60;
const MAX_CONFIRM_TTL_SEC = 24 * 60 * 60;

/** A previewed line as read back to the customer (no internal currency field). */
export interface PreviewLine {
  productId: string;
  variantId: string;
  name: string;
  options: Record<string, string>;
  qty: number;
  unitPrice: string;
  lineTotal: string;
}

export type PreviewOrderResult =
  | {
      ok: true;
      currency: string;
      /** POST-adjustment grand total (§2) */
      total: string;
      lines: PreviewLine[];
      /** HMAC token the agent passes to create_order a turn later. */
      confirmationToken: string;
      /** absolute expiry, unix seconds */
      expiresAt: number;
      /** short human summary the agent reads back verbatim */
      summary: string;
      /** §2 applyPromotions itemization behind the post-adjustment total */
      adjustments: Adjustment[];
      /** engine PromoFlags + 'backorder' — e.g. coupon_invalid, bxgy_eligible */
      flags: string[];
      /** chaty-templated §2 step-5 evidence, e.g. "free shipping: Summer promo" */
      evidence: string[];
      /** normalized UPPERCASE coupon that actually applied, else null */
      couponCode: string | null;
    }
  | { ok: false; issues: LineIssue[] }
  | { ok: false; mixedCurrency: true };

function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}

interface TenantOrderSettings {
  allowBackorders: boolean;
  ttlSec: number;
}

/** Read the order-relevant tenant settings (tenants is the RLS-free root; select by id). */
async function readTenantOrderSettings(
  tx: TenantTx,
  tenantId: string,
): Promise<TenantOrderSettings> {
  const { eq } = drizzleOperators(tx);
  const rows = await tx
    .select({ settings: tenants.settings })
    .from(tenants)
    .where(eq(tenants.id, tenantId))
    .limit(1);
  const settings = rows[0]?.settings;
  const obj =
    typeof settings === "object" && settings !== null && !Array.isArray(settings)
      ? (settings as Record<string, unknown>)
      : {};
  const allowBackorders = obj["allow_backorders"] === true;
  const rawTtl = obj["order_confirm_ttl_seconds"];
  const ttlSec =
    typeof rawTtl === "number" && Number.isInteger(rawTtl) && rawTtl >= 60
      ? Math.min(rawTtl, MAX_CONFIRM_TTL_SEC)
      : DEFAULT_CONFIRM_TTL_SEC;
  return { allowBackorders, ttlSec };
}

function lineTotalOf(line: ResolvedLine): string {
  // priceLines already validated every unitPrice; recompute the display line total.
  const [i, f = "00"] = line.unitPrice.split(".");
  const cents = Number(i) * 100 + Number((f + "00").slice(0, 2));
  const total = cents * line.qty;
  return `${Math.floor(total / 100)}.${(total % 100).toString().padStart(2, "0")}`;
}

function buildSummary(
  lines: ResolvedLine[],
  total: string,
  currency: string,
  adjustments: readonly Adjustment[],
): string {
  const parts = lines.map((l) => {
    const opts = Object.entries(l.options)
      .map(([k, v]) => `${k}: ${v}`)
      .join(", ");
    const label = opts ? `${l.name} (${opts})` : l.name;
    return `${l.qty} × ${label} @ ${l.unitPrice} ${currency}`;
  });
  // Every displayed amount is the post-adjustment truth (§2): itemize each
  // discount, then the post-adjustment Total.
  const adjParts = adjustments.map((a) => `− ${a.amount} ${currency} (${a.name})`);
  const body = adjParts.length > 0 ? `${parts.join("; ")}. ${adjParts.join("; ")}.` : `${parts.join("; ")}.`;
  return `${body} Total: ${total} ${currency}.`;
}

/**
 * Preview an order. Returns either a priced summary + confirmation token, or the
 * per-line issues the model must repair (missing options, out of stock, unknown
 * product). Mixed-currency and unpriceable data fail the whole preview closed.
 */
export async function previewOrder(
  tenantId: string,
  conversationId: string,
  rawInput: unknown,
): Promise<PreviewOrderResult> {
  const input = previewOrderInputSchema.parse(rawInput);
  const contact = cleanContact(input.contact);

  // Settings (backorders + ttl) — a quick tenant read before resolution.
  const settings = await withTenant(tenantId, (tx) =>
    readTenantOrderSettings(tx, tenantId),
  );

  const now = new Date();
  const resolved = await resolveByOptions(tenantId, input.items, {
    tenantAllowBackorders: settings.allowBackorders,
    now,
  });
  if (!resolved.ok) {
    return "mixedCurrency" in resolved
      ? { ok: false, mixedCurrency: true }
      : { ok: false, issues: resolved.issues };
  }

  const exp = nowSec() + settings.ttlSec;
  const couponInput = input.couponCode;

  // ONE withTenant for pricing + the insert-first nonce, so priceAndPromote
  // receives an open tx and never acquires a nested pool connection (§11.3): the
  // nonce row exists before the token is handed out (audit M4), and the payload
  // hash is taken over the SAME priced result the token carries.
  const built = await withTenant(tenantId, async (tx) => {
    const applyOpts: { couponCode?: string; now: Date } = { now };
    if (couponInput !== undefined) applyOpts.couponCode = couponInput;
    const p = await priceAndPromote(tx, tenantId, resolved.lines, applyOpts);
    if (p === null) return null;
    const payloadHash = computePayloadHash(p.lines, p.total, p.currency, exp, p.couponCode);
    const [row] = await tx
      .insert(orderConfirmTokens)
      .values({
        tenantId,
        conversationId,
        payloadHash,
        expiresAt: new Date(exp * 1000),
      })
      .returning({ tokenId: orderConfirmTokens.tokenId });
    if (!row) throw new Error("previewOrder: confirm-token insert returned no row");
    return { priced: p, tokenId: row.tokenId };
  });
  // A corrupt effective price / unpriceable line fails the whole preview closed.
  if (built === null) return { ok: false, mixedCurrency: true };
  const { priced, tokenId } = built;

  const payload: ConfirmTokenPayload = {
    v: 1,
    tokenId,
    tenantId,
    conversationId,
    lines: priced.lines,
    total: priced.total,
    currency: priced.currency,
    contact,
    couponCode: priced.couponCode,
    adjustments: priced.adjustments,
    exp,
  };
  const confirmationToken = mintConfirmationToken(payload);

  const lines: PreviewLine[] = priced.lines.map((l) => ({
    productId: l.productId,
    variantId: l.variantId,
    name: l.name,
    options: l.options,
    qty: l.qty,
    unitPrice: l.unitPrice,
    lineTotal: lineTotalOf(l),
  }));

  return {
    ok: true,
    currency: priced.currency,
    total: priced.total,
    lines,
    confirmationToken,
    expiresAt: exp,
    summary: buildSummary(priced.lines, priced.total, priced.currency, priced.adjustments),
    adjustments: priced.adjustments,
    flags: priced.flags,
    evidence: priced.evidence,
    couponCode: priced.couponCode,
  };
}
