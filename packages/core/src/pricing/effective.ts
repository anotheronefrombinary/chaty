/**
 * v1.3 §2 effectiveUnitPrice — ALL arithmetic in integer cents (orders/money.ts),
 * fail-closed on parse errors. sale active = sale_price != null AND
 * (sale_starts_at null OR now >= it) AND (sale_ends_at null OR now <= it) —
 * both edges INCLUSIVE. tier = greatest min_qty <= qty. effective =
 * min(base, activeSale, tierPrice), customer-favorable and deterministic.
 * compare_at_price stays display-only and never enters this computation.
 * Currency belt: tiers whose currency differs from the variant's are EXCLUDED
 * (min() must never compare across currencies) — the exclusion is logged by
 * callers that own a logger; this function stays pure.
 *
 * priceBounds — §2: LOWEST-POSSIBLE / HIGHEST-POSSIBLE bounds, never
 * effective-now snapshots. priceMin = min over ACTIVE variants of (base,
 * sale_price IGNORING THE WINDOW ENTIRELY, lowest tier). priceMax = max of
 * base prices only. Time can only make the stored range too WIDE — the exact
 * effective price is re-checked per result row at query time (the belt).
 */
import { centsToMoney, moneyToCents } from "../orders/money";

export interface EffectivePriceVariant {
  price: string;
  salePrice: string | null;
  saleStartsAt: Date | null;
  saleEndsAt: Date | null;
  currency: string;
}
export interface EffectiveTier { minQty: number; unitPrice: string; currency: string }
export interface EffectiveUnitPrice {
  cents: number;
  money: string;
  onSale: boolean;
  source: "base" | "sale" | "tier";
  saleEndsAt: string | null;
}

export function saleActive(v: EffectivePriceVariant, now: Date): boolean {
  if (v.salePrice === null) return false;
  if (v.saleStartsAt !== null && now.getTime() < v.saleStartsAt.getTime()) return false;
  if (v.saleEndsAt !== null && now.getTime() > v.saleEndsAt.getTime()) return false;
  return true;
}

export function effectiveUnitPrice(
  variant: EffectivePriceVariant,
  tiers: readonly EffectiveTier[],
  qty: number,
  now: Date,
): EffectiveUnitPrice | null {
  if (!Number.isInteger(qty) || qty < 1) return null;
  const base = moneyToCents(variant.price);
  if (base === null) return null;

  let cents = base;
  let source: EffectiveUnitPrice["source"] = "base";

  if (saleActive(variant, now)) {
    const sale = moneyToCents(variant.salePrice as string);
    if (sale === null) return null;
    if (sale < cents) {
      cents = sale;
      source = "sale";
    }
  }

  let tierPick: EffectiveTier | null = null;
  for (const tier of tiers) {
    if (tier.currency !== variant.currency) continue; // currency belt
    if (tier.minQty > qty) continue;
    if (tierPick === null || tier.minQty > tierPick.minQty) tierPick = tier;
  }
  if (tierPick !== null) {
    const tierCents = moneyToCents(tierPick.unitPrice);
    if (tierCents === null) return null;
    if (tierCents < cents) {
      cents = tierCents;
      source = "tier";
    }
  }

  const onSale = cents < base;
  const activeSaleEnds =
    saleActive(variant, now) && variant.saleEndsAt !== null && onSale
      ? variant.saleEndsAt.toISOString()
      : null;
  return { cents, money: centsToMoney(cents), onSale, source, saleEndsAt: activeSaleEnds };
}

export function priceBounds(
  variants: ReadonlyArray<EffectivePriceVariant & { active: boolean }>,
  tiersByVariant: ReadonlyArray<readonly EffectiveTier[]>,
): { priceMin: string | null; priceMax: string | null } {
  let min: number | null = null;
  let max: number | null = null;
  for (const [i, v] of variants.entries()) {
    if (!v.active) continue;
    const base = moneyToCents(v.price);
    if (base === null) continue; // fail-closed per variant: skip, never guess
    const candidates = [base];
    const sale = v.salePrice === null ? null : moneyToCents(v.salePrice);
    if (sale !== null) candidates.push(sale); // window IGNORED on purpose
    for (const tier of tiersByVariant[i] ?? []) {
      if (tier.currency !== v.currency) continue;
      const t = moneyToCents(tier.unitPrice);
      if (t !== null) candidates.push(t);
    }
    const lo = Math.min(...candidates);
    min = min === null ? lo : Math.min(min, lo);
    max = max === null ? base : Math.max(max, base); // sales/tiers never raise it
  }
  return {
    priceMin: min === null ? null : centsToMoney(min),
    priceMax: max === null ? null : centsToMoney(max),
  };
}
