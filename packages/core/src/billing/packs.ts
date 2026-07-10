/**
 * Credit packs (SPEC §5.1). One credit = one AI reply; businesses buy prepaid
 * packs and Stripe Checkout grants them on `checkout.session.completed`.
 *
 * PLACEHOLDER PRICES. §5.1: "set your own prices; your raw cost is roughly
 * $0.001–0.015 per reply, so even $10 per 1,000 leaves margin." The amounts
 * below are deliberately conservative placeholders — the ONLY place prices
 * live, so launch pricing is one edit here, never scattered through code.
 *
 * Money handling: pack prices are Stripe `unit_amount`s — integers in the
 * currency's MINOR unit (cents). Credits are integers. The server ALWAYS
 * derives the amount and the granted credits from THIS config by `pack_id`;
 * the client only ever names a pack id, never a price or a credit count
 * (CLAUDE.md iron rule: server recomputes all money, never trust the client).
 */
import { z } from "zod";

export interface CreditPack {
  /**
   * Stable id — sent to Stripe as `metadata.pack_id`, echoed back by the
   * webhook, and used to re-derive credits server-side. NEVER reuse an id for a
   * pack with different credits/price: past Checkout sessions carry the old id.
   */
  id: string;
  /** Credits granted on purchase (integer; 1 credit = 1 AI reply, §5). */
  credits: number;
  /**
   * Price in the currency's MINOR unit (cents) — the Stripe `unit_amount`.
   * PLACEHOLDER (§5.1: set real prices before launch).
   */
  priceCents: number;
  /** ISO-4217, lowercase (Stripe convention). PLACEHOLDER. */
  currency: string;
  /** Human label — the Stripe Checkout line-item name and the dashboard label. */
  label: string;
}

/**
 * The three starter packs from SPEC §5.1 (500 / 2,000 / 10,000 credits).
 * Prices are PLACEHOLDERS with a mild volume discount ($0.020 → $0.015 →
 * $0.012 per credit); replace before charging real money.
 */
export const CREDIT_PACKS: readonly CreditPack[] = [
  { id: "starter", credits: 500, priceCents: 1000, currency: "usd", label: "500 credits" },
  { id: "growth", credits: 2000, priceCents: 3000, currency: "usd", label: "2,000 credits" },
  { id: "scale", credits: 10000, priceCents: 12000, currency: "usd", label: "10,000 credits" },
] as const;

/** All valid pack ids (for zod enums / validation at the route boundary). */
export const CREDIT_PACK_IDS = CREDIT_PACKS.map((p) => p.id) as [string, ...string[]];

/** zod schema for a pack id — use at the checkout route boundary. */
export const packIdSchema = z.enum(CREDIT_PACK_IDS);

/** Look up a pack by id, or `undefined` if unknown. */
export function getCreditPack(packId: string): CreditPack | undefined {
  return CREDIT_PACKS.find((p) => p.id === packId);
}
