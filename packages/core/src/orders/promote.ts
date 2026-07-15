/**
 * §2/§11.3 shared pricing pass — BOTH preview and confirm flow through this so
 * their math can never diverge. Takes the caller's ALREADY-OPEN tx and opens NO
 * withTenant of its own (no nested pool acquire on the money path; one snapshot
 * for re-resolve + promotions + consume + insert). Lines arrive already
 * effective-priced (resolve.ts); this loads active promotions on the passed tx
 * (ORDER BY id ASC, windows checked, category scopes descendant-expanded) and
 * runs the pure engine.
 */
import { type TenantTx } from "@chaty/db";
import { drizzleOperators } from "../products/operators";
import {
  applyPromotions,
  loadActivePromotionsTx,
  type Adjustment,
  type EngineLine,
} from "../pricing";
import { centsToMoney, moneyToCents } from "./money";
import { priceLines, type ResolvedLine } from "./resolve";

export interface PricedOrder {
  lines: ResolvedLine[];
  total: string; // POST-adjustment, floor 0
  currency: string;
  adjustments: Adjustment[];
  flags: string[]; // engine PromoFlags + 'backorder' when any line has it
  evidence: string[];
  couponCode: string | null; // normalized UPPERCASE code that actually applied, else null
}

/** Brand/category/external facets each line product contributes to promo scoping. */
interface LineMetadata {
  brandId: string | null;
  categoryIds: string[];
  isExternal: boolean;
}

/**
 * ONE query over the distinct line products (on the PASSED tx) → the scope
 * facets the pure engine matches against (brand, ANY category assignment,
 * external flag). Products with no category rows come back with an empty array.
 */
async function loadLineMetadata(
  tx: TenantTx,
  tenantId: string,
  productIds: readonly string[],
): Promise<Map<string, LineMetadata>> {
  const map = new Map<string, LineMetadata>();
  if (productIds.length === 0) return map;
  const { sql } = drizzleOperators(tx);
  const res = await tx.execute(sql`
    select p.id::text as product_id,
           p.brand_id::text as brand_id,
           (p.product_type = 'external') as is_external,
           coalesce(
             array_agg(pc.category_id::text) filter (where pc.category_id is not null),
             '{}'
           ) as category_ids
      from products p
      left join product_categories pc
        on pc.product_id = p.id and pc.tenant_id = ${tenantId}
     where p.tenant_id = ${tenantId} and p.id in ${productIds}
     group by p.id, p.brand_id, p.product_type`);
  for (const r of res.rows as Array<{
    product_id: string;
    brand_id: string | null;
    is_external: boolean;
    category_ids: string[] | null;
  }>) {
    map.set(r.product_id, {
      brandId: r.brand_id,
      categoryIds: r.category_ids ?? [],
      isExternal: r.is_external === true,
    });
  }
  return map;
}

/**
 * Price the resolved lines through the §2 promotion engine on the caller's tx.
 * Returns null (fail closed) when a subtotal/currency cannot be recomputed or a
 * line's effective price does not parse. `priceAndPromote` performs NO
 * `withTenant` of its own — the caller owns the transaction.
 */
export async function priceAndPromote(
  tx: TenantTx,
  tenantId: string,
  lines: readonly ResolvedLine[],
  opts: { couponCode?: string; now: Date },
): Promise<PricedOrder | null> {
  // Pre-adjustment subtotal + shared currency (mixed currency / bad money → null).
  const priced = priceLines(lines);
  if (priced === null) return null;

  const meta = await loadLineMetadata(
    tx,
    tenantId,
    [...new Set(lines.map((l) => l.productId))],
  );
  const engineLines: EngineLine[] = [];
  for (const [index, line] of lines.entries()) {
    const unitCents = moneyToCents(line.unitPrice);
    if (unitCents === null) return null; // fail closed
    const m = meta.get(line.productId);
    engineLines.push({
      index,
      productId: line.productId,
      qty: line.qty,
      unitCents,
      currency: line.currency,
      brandId: m?.brandId ?? null,
      categoryIds: m?.categoryIds ?? [],
      isExternal: m?.isExternal ?? false,
    });
  }

  const promotions = await loadActivePromotionsTx(tx, tenantId, opts.now);
  // exactOptionalPropertyTypes: only set couponCode when actually supplied.
  const applyOpts: { couponCode?: string; now: Date } = { now: opts.now };
  if (opts.couponCode !== undefined) applyOpts.couponCode = opts.couponCode;
  const result = applyPromotions(engineLines, promotions, applyOpts);

  // The supplied code "applied" only if some adjustment came from a promo whose
  // code matches it (case-insensitively); otherwise it stays null and the engine
  // has already flagged coupon_invalid.
  const rawCode = opts.couponCode?.trim().toUpperCase();
  let couponCode: string | null = null;
  if (rawCode !== undefined && rawCode.length > 0) {
    const codeById = new Map(promotions.map((p) => [p.id, p.code]));
    if (result.adjustments.some((a) => codeById.get(a.promotionId) === rawCode)) {
      couponCode = rawCode;
    }
  }

  const flags: string[] = [...result.flags];
  if (lines.some((l) => l.backorder)) flags.push("backorder");

  return {
    lines: [...lines],
    total: centsToMoney(result.totalCents),
    currency: priced.currency,
    adjustments: result.adjustments,
    flags,
    evidence: result.evidence,
    couponCode,
  };
}
