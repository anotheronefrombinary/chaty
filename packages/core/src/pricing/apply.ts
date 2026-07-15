/**
 * v1.3 §2 applyPromotions — PURE deterministic engine. Integer cents only.
 * Determinism contract (§2, verbatim):
 *  (a) input promos re-sorted by id ASC; output is a pure function of the sets;
 *  (b) "single best" tie-breaks: largest discount in cents, then lexicographically
 *      smallest promotion id;
 *  (c) bxgy: promos in canonical order; lines expand into units priced at their
 *      post-step-2 unit price; unit roles are DISJOINT across all bxgy activity;
 *      buy-set fills from the HIGHEST-priced qualifying units, get-items discount
 *      the CHEAPEST qualifying units remaining; shortfall → discount those present
 *      + emit bxgy_eligible. Ties at equal price break by line index, then unit
 *      ordinal. NORMATIVE: buyQty=2,getQty=1 with exactly 2 qualifying units →
 *      both form the buy-set, NO discount, bxgy_eligible.
 *  (d) every adjustment amount is integer cents rounded half-up AT THE POINT it
 *      is computed: percent → bp (= percent×100), discount =
 *      floor((cents × bp + 5000) / 10000). No decimal/float arithmetic anywhere.
 *      The formula is evaluated EXACTLY in BigInt with a safe-integer/range
 *      guard that fails closed — cents × bp overflows 2^53 within the
 *      numeric(12,2) domain (MAX_CENTS × 10000 ≈ 1e16).
 *      All id ordering (canonical promo sort, "single best" tie-break, adjustment
 *      output order) uses compareIdAsc (codepoint order) — NEVER localeCompare.
 * free_shipping (§2 step 5): NO delivery-fee arithmetic — flag + a 0.00
 * adjustment + the ENGLISH-TEMPLATED evidence segment `free shipping: <name>`
 * (always English so the §16.4 /free (?:shipping|delivery|return)/i evidence
 * regex matches regardless of the promo's own name/language).
 * Code-bearing promos (step 6) apply ONLY when couponCode matches
 * case-insensitively; a non-matching supplied code emits coupon_invalid.
 * Money-bearing promos in another currency are skipped per order with
 * promo_currency_mismatch. scope:'all' excludes external products.
 */
import { centsToMoney, moneyToCents } from "../orders/money";
import type {
  AmountOffConfig,
  AppliesTo,
  BxgyConfig,
  CartAmountConfig,
  CartPercentConfig,
  PercentOffConfig,
  PromotionConfig,
  PromotionType,
} from "./promotions";

export interface EngineLine {
  index: number;             // server-resolved line order — the bxgy tie-break
  productId: string;
  qty: number;
  unitCents: number;         // post-effectiveUnitPrice
  currency: string;
  brandId: string | null;
  categoryIds: readonly string[]; // ANY assignment, primary not required
  isExternal: boolean;       // scope:'all' excludes external products
}
export interface LoadedPromotion {
  id: string;
  name: string;
  type: PromotionType;
  code: string | null;
  // For type 'bxgy', config.buyScope/config.getScope are the engine's ONLY scope
  // source and, like appliesTo, arrive DESCENDANT-EXPANDED from the loader.
  config: PromotionConfig;
  appliesTo: AppliesTo;      // categories scopes arrive DESCENDANT-EXPANDED (loader)
}
export interface Adjustment {
  promotionId: string; name: string; type: PromotionType;
  amount: string;            // money string; "0.00" for free_shipping
  lines: number[];           // EngineLine.index values it touched
}
export type PromoFlag = "bxgy_eligible" | "coupon_invalid" | "promo_currency_mismatch" | "free_shipping";
export interface ApplyPromotionsResult {
  lines: Array<{ index: number; unitCents: number; qty: number; discountCents: number }>;
  adjustments: Adjustment[];
  flags: PromoFlag[];
  /** chaty-templated §2 step-5 evidence, e.g. "free shipping: Summer promo" */
  evidence: string[];
  /** post-adjustment order total, floor 0 */
  totalCents: number;
}

export function toBasisPoints(percent: number): number {
  return Math.round(percent * 100);
}
export function percentDiscountCents(cents: number, bp: number): number {
  if (!Number.isSafeInteger(cents) || cents < 0 || !Number.isSafeInteger(bp) || bp < 0 || bp > 10000) {
    throw new RangeError(`percentDiscountCents: invalid input cents=${cents} bp=${bp}`);
  }
  // §2d normative: floor((cents × bp + 5000) / 10000), computed EXACTLY —
  // cents×bp exceeds 2^53 within the numeric(12,2) domain (MAX_CENTS × 10000 ≈ 1e16).
  // BigInt division truncates toward zero = floor for non-negative operands.
  return Number((BigInt(cents) * BigInt(bp) + 5000n) / 10000n); // result ≤ cents, always safe
}
/**
 * Codepoint (UTF-16 code-unit) order — matches Postgres uuid byte order for
 * canonical lowercase uuids; NEVER localeCompare (locale/ICU-dependent, would
 * violate the §2 purity contract). The ONLY string comparator in apply.ts.
 */
export function compareIdAsc(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function matchesScope(line: EngineLine, scope: AppliesTo): boolean {
  switch (scope.scope) {
    case "all": return !line.isExternal;
    case "products": return scope.ids.includes(line.productId);
    case "brands": return line.brandId !== null && scope.ids.includes(line.brandId);
    case "categories": return line.categoryIds.some((id) => scope.ids.includes(id));
  }
}

/** The currency a money-bearing promo is bound to, or null when currency-agnostic. */
function promoCurrency(p: LoadedPromotion): string | null {
  switch (p.type) {
    case "amount_off": return (p.config as AmountOffConfig).currency;
    case "cart_amount": return (p.config as CartAmountConfig).currency;
    case "cart_percent": {
      const c = p.config as CartPercentConfig;
      return c.minSubtotal !== undefined ? (c.currency ?? null) : null;
    }
    default: return null;
  }
}

/** Step-2 per-line discount for a product-scoped promo (percent_off/amount_off). */
function productScopedLineDiscount(p: LoadedPromotion, ln: EngineLine): number {
  if (p.type === "percent_off") {
    const cfg = p.config as PercentOffConfig;
    const perUnit = percentDiscountCents(ln.unitCents, toBasisPoints(cfg.percent));
    return perUnit * ln.qty;
  }
  // amount_off — the amount applies PER LINE ONCE, capped at the line total.
  const cfg = p.config as AmountOffConfig;
  const amountCents = moneyToCents(cfg.amount);
  if (amountCents === null) return 0;
  return Math.min(ln.unitCents * ln.qty, amountCents);
}

interface Unit {
  lineIndex: number;
  ordinal: number;
  priceCents: number; // post-step-2 unit price
  line: EngineLine;   // scope matching source
}

export function applyPromotions(
  lines: readonly EngineLine[],
  promotions: readonly LoadedPromotion[],
  opts: { couponCode?: string; now: Date },
): ApplyPromotionsResult {
  // (a) canonical order: output is a pure function of the input sets.
  const sortedLines = [...lines].sort((a, b) => a.index - b.index);
  const sortedPromos = [...promotions].sort((a, b) => compareIdAsc(a.id, b.id));

  if (sortedLines.length === 0) {
    return { lines: [], adjustments: [], flags: [], evidence: [], totalCents: 0 };
  }
  // Single order currency — mixed-currency lines are rejected upstream.
  const orderCurrency = sortedLines[0]!.currency;

  const flags = new Set<PromoFlag>();
  const evidence: string[] = [];

  // Line-attributed discount (step 2 + bxgy); cart/free_shipping never land here.
  const lineDiscount = new Map<number, number>();
  const addLineDiscount = (idx: number, cents: number) =>
    lineDiscount.set(idx, (lineDiscount.get(idx) ?? 0) + cents);

  // One accumulator per promotion id (each promo participates in exactly one step).
  const adj = new Map<string, { promo: LoadedPromotion; cents: number; lines: Set<number> }>();
  const addAdj = (promo: LoadedPromotion, cents: number, lineIdx: number) => {
    let e = adj.get(promo.id);
    if (e === undefined) {
      e = { promo, cents: 0, lines: new Set<number>() };
      adj.set(promo.id, e);
    }
    e.cents += cents;
    e.lines.add(lineIdx);
  };

  // ── Step 1 gates: coupon (§2 step 6) + currency (promo currency rule) ──
  const rawCoupon = opts.couponCode?.trim().toUpperCase();
  const couponSupplied = rawCoupon !== undefined && rawCoupon.length > 0;
  const coupon = couponSupplied ? rawCoupon : undefined;
  if (couponSupplied && !sortedPromos.some((p) => p.code !== null && p.code === coupon)) {
    flags.add("coupon_invalid");
  }

  const eligible: LoadedPromotion[] = [];
  for (const p of sortedPromos) {
    // Coded promos apply ONLY on an exact (case-insensitive) coupon match.
    if (p.code !== null && p.code !== coupon) continue;
    // Money-bearing promo in another currency → skipped, never cross-currency math.
    const pc = promoCurrency(p);
    if (pc !== null && pc !== orderCurrency) {
      flags.add("promo_currency_mismatch");
      continue;
    }
    eligible.push(p);
  }

  // ── Step 2: single best product-scoped promo per line (no stacking) ──
  for (const ln of sortedLines) {
    let best: { promo: LoadedPromotion; cents: number } | null = null;
    for (const p of eligible) {
      if (p.type !== "percent_off" && p.type !== "amount_off") continue;
      if (!matchesScope(ln, p.appliesTo)) continue;
      const cents = productScopedLineDiscount(p, ln);
      if (cents <= 0) continue;
      if (
        best === null ||
        cents > best.cents ||
        (cents === best.cents && compareIdAsc(p.id, best.promo.id) < 0)
      ) {
        best = { promo: p, cents };
      }
    }
    if (best !== null) {
      addAdj(best.promo, best.cents, ln.index);
      addLineDiscount(ln.index, best.cents);
    }
  }

  // ── Step 3: bxgy — expand lines into units at their post-step-2 price ──
  const units: Unit[] = [];
  for (const ln of sortedLines) {
    const disc = lineDiscount.get(ln.index) ?? 0; // step-2 discount so far
    const perUnit = Math.floor(disc / ln.qty);
    const remainder = disc % ln.qty; // first `remainder` units absorb one extra cent
    for (let u = 0; u < ln.qty; u++) {
      const reduction = perUnit + (u < remainder ? 1 : 0);
      units.push({ lineIndex: ln.index, ordinal: u, priceCents: ln.unitCents - reduction, line: ln });
    }
  }
  const consumed = new Set<Unit>(); // DISJOINT roles across ALL bxgy activity
  let anyBxgyEligible = false;
  for (const p of eligible) {
    if (p.type !== "bxgy") continue;
    const cfg = p.config as BxgyConfig;
    const getBp = toBasisPoints(cfg.getPercent);
    let sawShortfall = false;
    for (;;) {
      const buyPool = units.filter((u) => !consumed.has(u) && matchesScope(u.line, cfg.buyScope));
      if (buyPool.length < cfg.buyQty) break;
      // buy-set: highest-priced qualifying units (tie: line index, then ordinal).
      const buyPicks = [...buyPool]
        .sort((a, b) => b.priceCents - a.priceCents || a.lineIndex - b.lineIndex || a.ordinal - b.ordinal)
        .slice(0, cfg.buyQty);
      for (const u of buyPicks) consumed.add(u);
      const getPool = units.filter((u) => !consumed.has(u) && matchesScope(u.line, cfg.getScope));
      if (getPool.length === 0) {
        sawShortfall = true; // a buy-set formed but no get-item is present
        break;
      }
      // get-items: cheapest qualifying units remaining (tie: line index, then ordinal).
      const getPicks = [...getPool]
        .sort((a, b) => a.priceCents - b.priceCents || a.lineIndex - b.lineIndex || a.ordinal - b.ordinal)
        .slice(0, cfg.getQty);
      for (const u of getPicks) {
        consumed.add(u);
        const d = percentDiscountCents(u.priceCents, getBp);
        if (d > 0) {
          addAdj(p, d, u.lineIndex);
          addLineDiscount(u.lineIndex, d);
        }
      }
      if (getPicks.length < cfg.getQty) {
        sawShortfall = true; // discounted those present; short of get_qty
        break;
      }
    }
    const remBuy = units.filter((u) => !consumed.has(u) && matchesScope(u.line, cfg.buyScope)).length;
    const remGet = units.filter((u) => !consumed.has(u) && matchesScope(u.line, cfg.getScope)).length;
    if (sawShortfall || (remBuy >= cfg.buyQty && remGet === 0)) anyBxgyEligible = true;
  }
  if (anyBxgyEligible) flags.add("bxgy_eligible");

  // ── Step 4: cart-scoped single best on the post-line-discount subtotal ──
  let lineCentsTotal = 0;
  for (const ln of sortedLines) lineCentsTotal += ln.unitCents * ln.qty;
  let lineDiscTotal = 0;
  for (const d of lineDiscount.values()) lineDiscTotal += d;
  const subtotal = Math.max(0, lineCentsTotal - lineDiscTotal);

  let bestCart: { promo: LoadedPromotion; cents: number } | null = null;
  const considerCart = (promo: LoadedPromotion, cents: number) => {
    if (cents <= 0) return;
    if (
      bestCart === null ||
      cents > bestCart.cents ||
      (cents === bestCart.cents && compareIdAsc(promo.id, bestCart.promo.id) < 0)
    ) {
      bestCart = { promo, cents };
    }
  };
  for (const p of eligible) {
    if (p.type === "cart_percent") {
      const cfg = p.config as CartPercentConfig;
      if (cfg.minSubtotal !== undefined) {
        const minC = moneyToCents(cfg.minSubtotal);
        if (minC === null || subtotal < minC) continue;
      }
      considerCart(p, percentDiscountCents(subtotal, toBasisPoints(cfg.percent)));
    } else if (p.type === "cart_amount") {
      const cfg = p.config as CartAmountConfig;
      if (cfg.minSubtotal !== undefined) {
        const minC = moneyToCents(cfg.minSubtotal);
        if (minC === null || subtotal < minC) continue;
      }
      const amountCents = moneyToCents(cfg.amount);
      if (amountCents === null) continue;
      considerCart(p, Math.min(subtotal, amountCents));
    }
  }
  if (bestCart !== null) {
    const winner: { promo: LoadedPromotion; cents: number } = bestCart;
    adj.set(winner.promo.id, {
      promo: winner.promo,
      cents: winner.cents,
      lines: new Set<number>(sortedLines.map((l) => l.index)),
    });
  }

  // ── Step 5: free_shipping — flag + 0.00 adjustment + English evidence ──
  for (const p of eligible) {
    if (p.type !== "free_shipping") continue;
    const matched = sortedLines.filter((ln) => matchesScope(ln, p.appliesTo)).map((ln) => ln.index);
    if (matched.length === 0) continue;
    flags.add("free_shipping");
    evidence.push(`free shipping: ${p.name}`);
    adj.set(p.id, { promo: p, cents: 0, lines: new Set<number>(matched) });
  }

  // ── Step 6: assemble (deterministic ordering everywhere) ──
  const adjustments: Adjustment[] = [...adj.values()]
    .map((e) => ({
      promotionId: e.promo.id,
      name: e.promo.name,
      type: e.promo.type,
      amount: centsToMoney(e.cents),
      lines: [...e.lines].sort((a, b) => a - b),
    }))
    .sort((a, b) => compareIdAsc(a.promotionId, b.promotionId));

  let adjTotal = 0;
  for (const e of adj.values()) adjTotal += e.cents;

  const resultLines = sortedLines.map((ln) => ({
    index: ln.index,
    unitCents: ln.unitCents,
    qty: ln.qty,
    discountCents: lineDiscount.get(ln.index) ?? 0,
  }));

  return {
    lines: resultLines,
    adjustments,
    flags: [...flags].sort(compareIdAsc),
    evidence: [...evidence].sort(compareIdAsc),
    totalCents: Math.max(0, lineCentsTotal - adjTotal),
  };
}
