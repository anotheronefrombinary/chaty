/**
 * The `create_order` confirmation token (SPEC §11.3 / audit M4) — pure crypto,
 * no DB, no network. Makes a tampered or replayed order structurally
 * impossible:
 *
 *   token = base64url(payloadJson) "." base64url(HMAC-SHA256(secret, base64url))
 *
 * The HMAC is taken over the EXACT serialized bytes (like the anon-token codec),
 * so the verified payload is identical to the signed one. The payload carries
 * the server-resolved lines, total, currency, contact, the conversation binding,
 * the token_id, and the expiry — everything create_order needs, none of it
 * model-supplied. `payloadHash` (stored in order_confirm_tokens at preview) is a
 * separate digest over ONLY the money-critical fields (lines+total+currency+
 * expiry) so confirm-time re-resolution can be re-checked against it, defense in
 * depth beyond the MAC.
 *
 * Secret: ORDER_CONFIRM_SECRET, falling back to ANON_TOKEN_SECRET (already
 * required for the widget). Read at call time, never cached — process rotation
 * and tests both take effect immediately. Fail CLOSED: neither set throws.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { OrderContact } from "./schemas";
import type { ResolvedLine } from "./resolve";
import type { Adjustment } from "../pricing";

/** Payload carried inside the token — the whole previewed order, server-built. */
export interface ConfirmTokenPayload {
  v: 1;
  tokenId: string;
  tenantId: string;
  conversationId: string;
  lines: ResolvedLine[];
  total: string;
  currency: string;
  contact: OrderContact;
  /** normalized UPPERCASE coupon that actually applied at preview, else null */
  couponCode: string | null;
  /** the §2 applyPromotions itemization carried across the turn boundary */
  adjustments: Adjustment[];
  /** absolute expiry, unix seconds (in BOTH the MAC and the payloadHash) */
  exp: number;
}

const resolvedLineSchema = z.object({
  productId: z.string(),
  variantId: z.string(),
  name: z.string(),
  options: z.record(z.string(), z.string()),
  qty: z.number().int().positive(),
  unitPrice: z.string(),
  currency: z.string(),
});

const adjustmentSchema = z.object({
  promotionId: z.string(),
  name: z.string(),
  type: z.string(),
  amount: z.string(),
  lines: z.array(z.number().int()),
});

const payloadSchema = z.object({
  v: z.literal(1),
  tokenId: z.string(),
  tenantId: z.string(),
  conversationId: z.string(),
  lines: z.array(resolvedLineSchema).min(1),
  total: z.string(),
  currency: z.string(),
  contact: z.object({
    name: z.string().optional(),
    phone: z.string().optional(),
    email: z.string().optional(),
    address: z.string().optional(),
    comment: z.string().optional(),
  }),
  couponCode: z.string().nullable(),
  adjustments: z.array(adjustmentSchema),
  exp: z.number().int().positive(),
});

function getSecret(): string {
  const secret =
    process.env.ORDER_CONFIRM_SECRET || process.env.ANON_TOKEN_SECRET;
  if (!secret || secret.length === 0) {
    throw new Error(
      "@chaty/core/orders: neither ORDER_CONFIRM_SECRET nor ANON_TOKEN_SECRET is set — cannot sign or verify order confirmation tokens.",
    );
  }
  return secret;
}

function hmac(b64Payload: string): Buffer {
  return createHmac("sha256", getSecret()).update(b64Payload).digest();
}

function constEq(a: Buffer, b: Buffer): boolean {
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * Digest over ONLY the money-critical fields, canonicalized and order-independent
 * on variantId. Stored as order_confirm_tokens.payload_hash at preview and
 * re-checked against the confirm-time re-resolution. Identical inputs (same
 * variants, prices, qty, POST-adjustment total, currency, expiry, applied
 * coupon) → identical hash; a moved sale window or promotion changes the
 * post-adjustment total → hash mismatch → the §11.3 re-preview path.
 */
export function computePayloadHash(
  lines: readonly ResolvedLine[],
  total: string,
  currency: string,
  exp: number,
  couponCode: string | null,
): string {
  const canonicalLines = lines
    .map((l) => ({ v: l.variantId, q: l.qty, p: l.unitPrice }))
    .sort((a, b) => (a.v < b.v ? -1 : a.v > b.v ? 1 : a.q - b.q));
  const canonical = JSON.stringify({
    lines: canonicalLines,
    total,
    currency,
    exp,
    coupon: couponCode ?? null,
  });
  return createHmac("sha256", getSecret()).update(canonical).digest("hex");
}

/** Mint the client-facing token from a fully-built payload (token_id already assigned). */
export function mintConfirmationToken(payload: ConfirmTokenPayload): string {
  const b64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = hmac(b64).toString("base64url");
  return `${b64}.${sig}`;
}

export type VerifyTokenResult =
  | { ok: true; payload: ConfirmTokenPayload }
  | { ok: false };

/**
 * Verify a token's HMAC and decode+validate its payload. Signature is checked
 * BEFORE the payload is trusted; a malformed, truncated, or tampered token
 * returns { ok:false }. Expiry, single-use, and binding are enforced by the
 * caller against the DB (this module is pure).
 */
export function verifyConfirmationToken(token: string): VerifyTokenResult {
  if (typeof token !== "string") return { ok: false };
  const parts = token.split(".");
  if (parts.length !== 2) return { ok: false };
  const [b64, sig] = parts as [string, string];
  if (b64 === "" || sig === "") return { ok: false };

  let provided: Buffer;
  try {
    provided = Buffer.from(sig, "base64url");
  } catch {
    return { ok: false };
  }
  if (provided.length !== 32) return { ok: false };
  if (!constEq(hmac(b64), provided)) return { ok: false };

  let json: unknown;
  try {
    json = JSON.parse(Buffer.from(b64, "base64url").toString("utf8"));
  } catch {
    return { ok: false };
  }
  const parsed = payloadSchema.safeParse(json);
  if (!parsed.success) return { ok: false };
  return { ok: true, payload: parsed.data as ConfirmTokenPayload };
}
