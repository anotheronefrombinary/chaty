/**
 * Server-side order line resolution + pricing (SPEC §11.3 / §4).
 *
 * The model sends {productId, selectedOptions, qty}. The server resolves each
 * line to EXACTLY ONE active variant using the same tenant-scoped containment
 * logic as get_product_details — requiring the selection to cover every option
 * key (0 or >1 survivors, or an unchosen key, rejects the line back to the
 * model) — and recomputes unit_price + total from product_variants. A
 * model-supplied variant_id or price is impossible: no field for it exists.
 *
 * Currency is derived from the resolved variants' shared currency; mixed
 * currencies are rejected (impossible within one store). Out-of-stock lines are
 * rejected unless the tenant opted into backorders.
 *
 * This module is a READ path: `resolveByOptions` uses getProduct (its own
 * withTenant read); `reResolveByVariantId` runs inside a caller-supplied
 * transaction (confirm-time re-resolution, one consistent snapshot).
 */
import { productVariants, products, withTenant, type TenantTx } from "@chaty/db";
import { drizzleOperators } from "../products/operators";
import { getProduct, type ProductVariantRecord } from "../products/service";
import {
  normalizeOptionValues,
  toStringRecord,
} from "../products/normalize";
import { effectiveUnitPrice, type EffectiveTier } from "../pricing";
import type { OrderItemInput } from "./schemas";
import type { LineIssueReason } from "./errors";
import { centsToMoney, lineTotalCents, sumCents } from "./money";

/** One fully-resolved order line — every field is server-derived, none model-supplied. */
export interface ResolvedLine {
  productId: string;
  variantId: string;
  /** product name, for the order record + the readback summary */
  name: string;
  /** canonical (lowercase) option_values of the resolved variant */
  options: Record<string, string>;
  qty: number;
  /** the §2 EFFECTIVE unit price (sale/tier applied) as a numeric(12,2) string */
  unitPrice: string;
  /** the variant's currency — checked for cross-line agreement */
  currency: string;
  /** true when the line was admitted out-of-stock under an effective-'allow' backorder policy (§4) */
  backorder: boolean;
}

/** A line the server refused to resolve (returned to the model to repair). */
export interface LineIssue {
  index: number;
  productId: string;
  reason: LineIssueReason;
  /** For needs_options: the remaining option combinations to disambiguate. */
  candidates?: Record<string, string>[];
  /** min_qty/max_qty: the boundary the requested qty violated. */
  limit?: number;
  /** qty_step: the required order-quantity increment. */
  step?: number;
  /** external_product: where to buy it on the merchant store (may be null). */
  storeUrl?: string | null;
  /** grouped_product: the orderable member products (id+name), active only. */
  members?: Array<{ id: string; name: string }>;
}

export type ResolveResult =
  | { ok: true; lines: ResolvedLine[]; total: string; currency: string }
  | { ok: false; issues: LineIssue[] }
  | { ok: false; mixedCurrency: true };

export interface ResolveOptions {
  /** SPEC §4: a NULL variant backorder policy inherits this tenant-wide setting. */
  tenantAllowBackorders?: boolean;
  /** Sale-window / tier evaluation time — deterministic per request. */
  now?: Date;
}

/** A grouped parent's orderable member product (id + name). */
interface GroupedMember {
  id: string;
  name: string;
}

/**
 * §4 grouped-product gate: for the requested product ids, which are grouped
 * PARENTS (own ≥1 `grouped_child` relation, so they are not directly
 * orderable)? Returns a map keyed by grouped-parent id; the value lists the
 * ACTIVE member products (id+name) the customer should order instead. ONE query
 * per resolve call over all line products (map presence marks a grouped parent
 * even when it has no active members).
 */
async function loadGroupedParents(
  tenantId: string,
  productIds: readonly string[],
): Promise<Map<string, GroupedMember[]>> {
  const map = new Map<string, GroupedMember[]>();
  if (productIds.length === 0) return map;
  return withTenant(tenantId, async (tx) => {
    const { sql } = drizzleOperators(tx);
    const res = await tx.execute(sql`
      select pr.product_id::text as parent_id,
             pr.related_product_id::text as member_id,
             p.name as member_name,
             p.status as member_status
        from product_relations pr
        left join products p
          on p.id = pr.related_product_id and p.tenant_id = ${tenantId}
       where pr.tenant_id = ${tenantId}
         and pr.product_id in ${productIds}
         and pr.relation = 'grouped_child'
       order by pr.position asc, pr.related_product_id asc`);
    for (const r of res.rows as Array<{
      parent_id: string;
      member_id: string;
      member_name: string | null;
      member_status: string | null;
    }>) {
      const list = map.get(r.parent_id) ?? [];
      if (r.member_status === "active") {
        list.push({ id: r.member_id, name: r.member_name ?? "" });
      }
      map.set(r.parent_id, list);
    }
    return map;
  });
}

/** Variant contains the customer's stated choice (option_values ⊇ selectedOptions). */
function variantMatches(
  variantOptions: unknown,
  selected: Record<string, string>,
): boolean {
  const opts = toStringRecord(variantOptions);
  for (const [k, v] of Object.entries(selected)) {
    if (opts[k] !== v) return false;
  }
  return true;
}

/**
 * Resolve one variant from a product + a normalized selection, applying the §4
 * full-option-key-coverage rule. Returns the variant, a `candidates` list to
 * disambiguate, or null when nothing matches at all.
 */
function resolveVariant<V extends ProductVariantRecord>(
  variants: readonly V[],
  normSel: Record<string, string>,
):
  | { kind: "exact"; variant: V }
  | { kind: "ambiguous"; candidates: Record<string, string>[] } {
  const active = variants.filter((v) => v.active);
  const matching = active.filter((v) => variantMatches(v.optionValues, normSel));
  if (matching.length === 0) {
    return { kind: "ambiguous", candidates: [] };
  }
  const only = matching.length === 1 ? matching[0] : undefined;
  const fullCoverage =
    only !== undefined &&
    Object.keys(toStringRecord(only.optionValues)).every((k) =>
      Object.hasOwn(normSel, k),
    );
  if (fullCoverage && only !== undefined) {
    return { kind: "exact", variant: only };
  }
  return {
    kind: "ambiguous",
    candidates: matching.map((v) => toStringRecord(v.optionValues)),
  };
}

/**
 * Build the priced line from a resolved variant (shared by both resolution
 * paths). `unitPrice` is the §2 EFFECTIVE price (computed by the caller), never
 * the raw variant.price; `backorder` records an effective-'allow' admission.
 */
function toResolvedLine(
  productId: string,
  productName: string,
  variant: ProductVariantRecord,
  qty: number,
  unitPrice: string,
  backorder: boolean,
): ResolvedLine {
  return {
    productId,
    variantId: variant.id,
    name: productName,
    options: toStringRecord(variant.optionValues),
    qty,
    unitPrice,
    currency: variant.currency,
    backorder,
  };
}

/**
 * Recompute the grand total + derive the shared currency from resolved lines.
 * Never trusts a model-supplied total. Returns null on mixed currency or any
 * unparseable price (caller fails closed).
 */
export function priceLines(
  lines: readonly ResolvedLine[],
): { total: string; currency: string } | null {
  if (lines.length === 0) return null;
  const currency = lines[0]!.currency;
  const cents: number[] = [];
  for (const line of lines) {
    if (line.currency !== currency) return null; // mixed currency — impossible in one store
    const lt = lineTotalCents(line.unitPrice, line.qty);
    if (lt === null) return null;
    cents.push(lt);
  }
  const total = sumCents(cents);
  if (total === null) return null;
  return { total: centsToMoney(total), currency };
}

/**
 * PREVIEW-time resolution: {productId, selectedOptions, qty}[] → priced lines.
 * Each getProduct opens its own withTenant read (tenant-scoped; a foreign or
 * missing product is indistinguishable — both surface as product_not_found).
 */
export async function resolveByOptions(
  tenantId: string,
  items: readonly OrderItemInput[],
  opts: ResolveOptions = {},
): Promise<ResolveResult> {
  const tenantAllowBackorders = opts.tenantAllowBackorders === true;
  const now = opts.now ?? new Date();
  const lines: ResolvedLine[] = [];
  const issues: LineIssue[] = [];
  let dataError = false;

  const grouped = await loadGroupedParents(
    tenantId,
    [...new Set(items.map((i) => i.productId))],
  );

  for (const [index, item] of items.entries()) {
    const product = await getProduct(tenantId, item.productId);
    // (1) draft/archived are invisible — only 'active' products are orderable.
    if (product === null || product.status !== "active") {
      issues.push({ index, productId: item.productId, reason: "product_not_found" });
      continue;
    }
    // (2) external/affiliate products are bought on the merchant's store.
    if (product.productType === "external") {
      issues.push({
        index,
        productId: item.productId,
        reason: "external_product",
        storeUrl: product.externalUrl,
      });
      continue;
    }
    // (3) a grouped parent is a wrapper — its member products are ordered instead.
    const members = grouped.get(product.id);
    if (members !== undefined) {
      issues.push({ index, productId: item.productId, reason: "grouped_product", members });
      continue;
    }
    // (4) variant resolution (§4 full-option-key-coverage rule, unchanged).
    const normSel = normalizeOptionValues(item.selectedOptions);
    const resolved = resolveVariant(product.variants, normSel);
    if (resolved.kind === "ambiguous") {
      issues.push({
        index,
        productId: item.productId,
        reason: "needs_options",
        candidates: resolved.candidates,
      });
      continue;
    }
    const variant = resolved.variant;
    // (5) quantity rules — structured issues, never silent clamps (§4).
    const minQty = product.minOrderQty;
    const maxQty = product.maxOrderQty;
    const step = product.qtyStep;
    if (minQty !== null && item.qty < minQty) {
      issues.push({ index, productId: item.productId, reason: "min_qty", limit: minQty });
      continue;
    }
    if (maxQty !== null && item.qty > maxQty) {
      issues.push({ index, productId: item.productId, reason: "max_qty", limit: maxQty });
      continue;
    }
    if (step !== null && (item.qty - (minQty ?? 1)) % step !== 0) {
      issues.push({ index, productId: item.productId, reason: "qty_step", step });
      continue;
    }
    if (product.soldIndividually && item.qty > 1) {
      issues.push({ index, productId: item.productId, reason: "sold_individually" });
      continue;
    }
    // (6) backorder resolution: variant policy wins; NULL inherits the tenant setting.
    const policy = variant.backorderPolicy ?? (tenantAllowBackorders ? "allow" : "deny");
    let backorder = false;
    if (variant.stockStatus === "out_of_stock") {
      if (policy === "deny") {
        issues.push({ index, productId: item.productId, reason: "out_of_stock" });
        continue;
      }
      backorder = true;
    }
    // (7) §2 effective unit price (sale/tier); null = corrupt data → fail closed.
    const eff = effectiveUnitPrice(
      {
        price: variant.price,
        salePrice: variant.salePrice,
        saleStartsAt: variant.saleStartsAt,
        saleEndsAt: variant.saleEndsAt,
        currency: variant.currency,
      },
      variant.tiers,
      item.qty,
      now,
    );
    if (eff === null) {
      dataError = true;
      continue;
    }
    lines.push(toResolvedLine(product.id, product.name, variant, item.qty, eff.money, backorder));
  }

  if (issues.length > 0) return { ok: false, issues };
  // A corrupt effective price fails the whole order closed (like mixed currency).
  if (dataError) return { ok: false, mixedCurrency: true };
  const priced = priceLines(lines);
  // Every line resolved but pricing failed → mixed currency (impossible within
  // one store) or corrupt price data. Reject the whole order (fail closed).
  if (priced === null) return { ok: false, mixedCurrency: true };
  return { ok: true, lines, total: priced.total, currency: priced.currency };
}

/** A line as carried inside the confirmation token (variant already resolved). */
export interface TokenLine {
  productId: string;
  variantId: string;
  qty: number;
}

export type ReResolveResult =
  | { ok: true; lines: ResolvedLine[]; total: string; currency: string }
  | { ok: false; reason: "changed" | "mixed_currency" };

/**
 * CONFIRM-time re-resolution: re-fetch each variant BY ID inside the caller's
 * transaction and recompute prices from the CURRENT catalog. If a variant was
 * deleted/deactivated, or its price/currency moved since preview, the freshly
 * hashed payload will not match the stored payload_hash and the caller rejects
 * — the customer re-previews at the current price. One consistent snapshot.
 */
export async function reResolveByVariantId(
  tx: TenantTx,
  tenantId: string,
  tokenLines: readonly TokenLine[],
  now: Date = new Date(),
): Promise<ReResolveResult> {
  const { and, eq, inArray, sql } = drizzleOperators(tx);
  const variantIds = [...new Set(tokenLines.map((l) => l.variantId))];
  const productIds = [...new Set(tokenLines.map((l) => l.productId))];
  if (variantIds.length === 0) return { ok: false, reason: "changed" };

  const variantRows = await tx
    .select()
    .from(productVariants)
    .where(
      and(
        inArray(productVariants.id, variantIds),
        eq(productVariants.tenantId, tenantId),
      ),
    );
  const productRows = await tx
    .select({ id: products.id, name: products.name, status: products.status })
    .from(products)
    .where(
      and(inArray(products.id, productIds), eq(products.tenantId, tenantId)),
    );

  // §2 qty tiers for the resolved variants — same tx/snapshot as the re-resolve.
  const tiersByVariant = new Map<string, EffectiveTier[]>();
  const tierRes = await tx.execute(sql`
    select variant_id::text as variant_id, min_qty, unit_price, currency
      from price_tiers
     where tenant_id = ${tenantId} and variant_id in ${variantIds}
     order by min_qty asc`);
  for (const t of tierRes.rows as Array<{
    variant_id: string;
    min_qty: number;
    unit_price: string;
    currency: string;
  }>) {
    const list = tiersByVariant.get(t.variant_id) ?? [];
    list.push({ minQty: t.min_qty, unitPrice: t.unit_price, currency: t.currency });
    tiersByVariant.set(t.variant_id, list);
  }

  const variantById = new Map(variantRows.map((v) => [v.id, v]));
  const productById = new Map(productRows.map((p) => [p.id, p]));

  const lines: ResolvedLine[] = [];
  for (const tl of tokenLines) {
    const variant = variantById.get(tl.variantId);
    const product = productById.get(tl.productId);
    if (
      !variant ||
      !product ||
      !variant.active ||
      product.status === "archived" ||
      product.status === "draft" ||
      variant.productId !== tl.productId
    ) {
      return { ok: false, reason: "changed" };
    }
    const eff = effectiveUnitPrice(
      {
        price: variant.price,
        salePrice: variant.salePrice,
        saleStartsAt: variant.saleStartsAt,
        saleEndsAt: variant.saleEndsAt,
        currency: variant.currency,
      },
      tiersByVariant.get(tl.variantId) ?? [],
      tl.qty,
      now,
    );
    // A corrupt effective price at confirm forces a re-preview (catalog "changed").
    if (eff === null) return { ok: false, reason: "changed" };
    lines.push(toResolvedLine(product.id, product.name, variant, tl.qty, eff.money, false));
  }

  const priced = priceLines(lines);
  if (priced === null) return { ok: false, reason: "mixed_currency" };
  return { ok: true, lines, total: priced.total, currency: priced.currency };
}
