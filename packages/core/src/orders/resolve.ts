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
import { productVariants, products, type TenantTx } from "@chaty/db";
import { drizzleOperators } from "../products/operators";
import { getProduct, type ProductVariantRecord } from "../products/service";
import {
  normalizeOptionValues,
  toStringRecord,
} from "../products/normalize";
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
  /** numeric(12,2) string straight off the variant */
  unitPrice: string;
  /** the variant's currency — checked for cross-line agreement */
  currency: string;
}

/** A line the server refused to resolve (returned to the model to repair). */
export interface LineIssue {
  index: number;
  productId: string;
  reason: LineIssueReason;
  /** For needs_options: the remaining option combinations to disambiguate. */
  candidates?: Record<string, string>[];
}

export type ResolveResult =
  | { ok: true; lines: ResolvedLine[]; total: string; currency: string }
  | { ok: false; issues: LineIssue[] }
  | { ok: false; mixedCurrency: true };

export interface ResolveOptions {
  /** SPEC §11.3: out-of-stock lines are rejected unless the tenant allows backorders. */
  allowBackorders?: boolean;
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
function resolveVariant(
  variants: readonly ProductVariantRecord[],
  normSel: Record<string, string>,
):
  | { kind: "exact"; variant: ProductVariantRecord }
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

/** Build the priced line from a resolved variant (shared by both resolution paths). */
function toResolvedLine(
  productId: string,
  productName: string,
  variant: ProductVariantRecord,
  qty: number,
): ResolvedLine {
  return {
    productId,
    variantId: variant.id,
    name: productName,
    options: toStringRecord(variant.optionValues),
    qty,
    unitPrice: variant.price,
    currency: variant.currency,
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
  const allowBackorders = opts.allowBackorders === true;
  const lines: ResolvedLine[] = [];
  const issues: LineIssue[] = [];

  for (const [index, item] of items.entries()) {
    const product = await getProduct(tenantId, item.productId);
    if (product === null || !product.active) {
      issues.push({ index, productId: item.productId, reason: "product_not_found" });
      continue;
    }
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
    if (!allowBackorders && variant.stockStatus === "out_of_stock") {
      issues.push({ index, productId: item.productId, reason: "out_of_stock" });
      continue;
    }
    lines.push(toResolvedLine(product.id, product.name, variant, item.qty));
  }

  if (issues.length > 0) return { ok: false, issues };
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
): Promise<ReResolveResult> {
  const { and, eq, inArray } = drizzleOperators(tx);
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
    .select({ id: products.id, name: products.name, active: products.active })
    .from(products)
    .where(
      and(inArray(products.id, productIds), eq(products.tenantId, tenantId)),
    );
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
      product.active === false ||
      variant.productId !== tl.productId
    ) {
      return { ok: false, reason: "changed" };
    }
    lines.push(toResolvedLine(product.id, product.name, variant, tl.qty));
  }

  const priced = priceLines(lines);
  if (priced === null) return { ok: false, reason: "mixed_currency" };
  return { ok: true, lines, total: priced.total, currency: priced.currency };
}
