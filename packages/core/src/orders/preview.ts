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
import { cleanContact, previewOrderInputSchema } from "./schemas";
import { resolveByOptions, type LineIssue, type ResolvedLine } from "./resolve";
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
      total: string;
      lines: PreviewLine[];
      /** HMAC token the agent passes to create_order a turn later. */
      confirmationToken: string;
      /** absolute expiry, unix seconds */
      expiresAt: number;
      /** short human summary the agent reads back verbatim */
      summary: string;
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

function buildSummary(lines: ResolvedLine[], total: string, currency: string): string {
  const parts = lines.map((l) => {
    const opts = Object.entries(l.options)
      .map(([k, v]) => `${k}: ${v}`)
      .join(", ");
    const label = opts ? `${l.name} (${opts})` : l.name;
    return `${l.qty} × ${label} @ ${l.unitPrice} ${currency}`;
  });
  return `${parts.join("; ")}. Total: ${total} ${currency}.`;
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

  const resolved = await resolveByOptions(tenantId, input.items, {
    allowBackorders: settings.allowBackorders,
  });
  if (!resolved.ok) {
    return "mixedCurrency" in resolved
      ? { ok: false, mixedCurrency: true }
      : { ok: false, issues: resolved.issues };
  }

  const exp = nowSec() + settings.ttlSec;
  const payloadHash = computePayloadHash(
    resolved.lines,
    resolved.total,
    resolved.currency,
    exp,
  );

  // Insert-first: the nonce row exists before the token is handed out, so the
  // token can never reference a row that isn't there (SPEC §11.3 / audit M4).
  const tokenId = await withTenant(tenantId, async (tx) => {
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
    return row.tokenId;
  });

  const payload: ConfirmTokenPayload = {
    v: 1,
    tokenId,
    tenantId,
    conversationId,
    lines: resolved.lines,
    total: resolved.total,
    currency: resolved.currency,
    contact,
    exp,
  };
  const confirmationToken = mintConfirmationToken(payload);

  const lines: PreviewLine[] = resolved.lines.map((l) => ({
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
    currency: resolved.currency,
    total: resolved.total,
    lines,
    confirmationToken,
    expiresAt: exp,
    summary: buildSummary(resolved.lines, resolved.total, resolved.currency),
  };
}
