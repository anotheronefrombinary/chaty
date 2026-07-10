/**
 * Pure WooCommerce → NormalizedProduct mapping (§11.2). No HTTP, no DB — every
 * function is a pure transform so the mapping rules are unit-testable with plain
 * fixtures.
 *
 * §11.2 mapping rules, verbatim:
 *  - attributes flagged `variation:true`  → product `options`;
 *  - each variation's attribute combo     → variant `option_values`;
 *  - remaining attributes + `meta_data`    → product `attributes`;
 *  - `regular_price`/`sale_price`          → `compare_at_price`/`price`;
 *  - `stock_quantity`/`stock_status`       → variant stock;
 *  - grouped/external (and other) types    → skipped with a warning row.
 *
 * KEY/VALUE NORMALIZATION: this adapter emits RAW display-cased option/attribute
 * names+values. The single canonical lowercase pass (with the `_display` copies
 * §11.2 wants) is done DOWNSTREAM by the shared normalizers the dispatcher runs
 * — toCreateProductInput/toUpdateProductInput (normalize.ts) and the product
 * service — exactly as the foundation's normalize.test.ts fixtures assume.
 * Normalizing here as well would double-apply and strip the display copies, so
 * we deliberately do not.
 */
import type {
  NormalizedProduct,
  NormalizedStockStatus,
  NormalizedVariant,
} from "../types";
import type {
  WooImage,
  WooProduct,
  WooVariation,
} from "./types";

/** products.description is text(≤10 000); WooCommerce descriptions are HTML. */
const MAX_DESCRIPTION = 10_000;

/**
 * numeric(12,2) string or null. WooCommerce prices are already plain decimal
 * strings ("9.00", "19.99", "" when unset). We accept the canonical money form
 * as-is and coerce anything else (extra decimals, integers) via toFixed(2) so a
 * single odd price never fails the whole product's upsert. Empty / non-numeric /
 * negative → null (no price).
 */
const MONEY_RE = /^\d{1,10}(\.\d{1,2})?$/;

export function toMoney(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim();
  if (s === "") return null;
  if (MONEY_RE.test(s)) return s;
  const n = Number(s);
  if (!Number.isFinite(n) || n < 0) return null;
  const fixed = n.toFixed(2);
  return MONEY_RE.test(fixed) ? fixed : null;
}

/**
 * §11.2: regular_price/sale_price → compare_at_price/price. A genuine discount
 * (sale strictly below regular) puts sale in `price` and regular in
 * `compareAtPrice`; otherwise the regular (or the effective `price`) is the
 * price with no compare-at. Returns null when no usable price exists — the
 * caller skips/​warns rather than inventing one.
 */
export function mapWooPrice(
  regularPrice: unknown,
  salePrice: unknown,
  currentPrice: unknown,
): { price: string; compareAtPrice: string | null } | null {
  const regular = toMoney(regularPrice);
  const sale = toMoney(salePrice);
  const current = toMoney(currentPrice);

  if (sale !== null && regular !== null && Number(sale) < Number(regular)) {
    return { price: sale, compareAtPrice: regular };
  }
  if (sale !== null && regular === null) {
    return { price: sale, compareAtPrice: null };
  }
  if (regular !== null) return { price: regular, compareAtPrice: null };
  if (current !== null) return { price: current, compareAtPrice: null };
  return null;
}

/**
 * WooCommerce stock_status → our tri-state. `onbackorder` is purchasable, so it
 * maps to in_stock (a backorderable item should stay sellable/visible). An
 * unrecognized/absent status returns undefined → the product service derives the
 * status from stock_quantity instead.
 */
export function mapWooStockStatus(
  raw: unknown,
): NormalizedStockStatus | undefined {
  switch (String(raw ?? "").trim().toLowerCase()) {
    case "instock":
      return "in_stock";
    case "outofstock":
      return "out_of_stock";
    case "onbackorder":
      return "in_stock";
    default:
      return undefined;
  }
}

function stockQty(raw: number | null | undefined): number | null {
  return typeof raw === "number" && Number.isFinite(raw) ? raw : null;
}

/** Featured image src: the position-0 image if flagged, else the first one. */
function featuredImageUrl(images: WooImage[] | undefined): string | null {
  if (!images || images.length === 0) return null;
  const featured = images.find((img) => img.position === 0) ?? images[0];
  const src = featured?.src?.trim();
  return src ? src : null;
}

/** Light HTML → text so a description fits products.description and reads clean. */
export function htmlToText(html: string | undefined | null): string | null {
  if (!html) return null;
  const text = html
    .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#0?39;|&apos;/gi, "'")
    .replace(/\s+/g, " ")
    .trim();
  if (text === "") return null;
  return text.length > MAX_DESCRIPTION ? text.slice(0, MAX_DESCRIPTION) : text;
}

/** Descriptive (non-variation) attributes + public meta_data → attributes map. */
export function mapProductAttributes(
  product: WooProduct,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const attr of product.attributes ?? []) {
    if (attr.variation === true) continue; // → options, not attributes
    const name = attr.name?.trim();
    if (!name) continue;
    const values = (attr.options ?? [])
      .map((o) => (typeof o === "string" ? o.trim() : ""))
      .filter((o) => o !== "");
    if (values.length === 0) continue;
    out[name] = values.join(", ");
  }
  // meta_data: only public (non-`_`-prefixed) scalar values map cleanly.
  for (const meta of product.meta_data ?? []) {
    const key = meta.key?.trim();
    if (!key || key.startsWith("_")) continue;
    const value = meta.value;
    if (typeof value === "string") {
      const v = value.trim();
      if (v !== "") out[key] = v;
    } else if (typeof value === "number" || typeof value === "boolean") {
      out[key] = String(value);
    }
    // arrays/objects/null are unmappable to a key→string attribute; skipped.
  }
  return out;
}

/** variation:true attributes → product options ([{name, values}]). */
function mapProductOptions(
  product: WooProduct,
): { name: string; values: string[] }[] {
  const out: { name: string; values: string[] }[] = [];
  for (const attr of product.attributes ?? []) {
    if (attr.variation !== true) continue;
    const name = attr.name?.trim();
    if (!name) continue;
    const values = (attr.options ?? [])
      .map((o) => (typeof o === "string" ? o.trim() : ""))
      .filter((o) => o !== "");
    if (values.length === 0) continue;
    out.push({ name, values });
  }
  return out;
}

/** Native brand (brands[0]); undefined when the store has no Brands data. */
function mapBrand(product: WooProduct): string | undefined {
  const brands = product.brands;
  if (Array.isArray(brands) && brands.length > 0) {
    const name = brands[0]?.name?.trim();
    if (name) return name;
  }
  return undefined;
}

function firstCategory(product: WooProduct): string | undefined {
  const name = product.categories?.[0]?.name?.trim();
  return name ? name : undefined;
}

function commonFields(
  product: WooProduct,
  currency: string | null,
): Omit<NormalizedProduct, "productType" | "variants"> {
  const description = htmlToText(product.description ?? product.short_description);
  const brand = mapBrand(product);
  const category = firstCategory(product);
  const imageUrl = featuredImageUrl(product.images);
  const url = product.permalink?.trim();
  const attributes = mapProductAttributes(product);
  return {
    externalId: String(product.id),
    name: (product.name ?? "").trim(),
    ...(description !== null ? { description } : {}),
    ...(brand !== undefined ? { brand } : {}),
    ...(category !== undefined ? { category } : {}),
    ...(Object.keys(attributes).length > 0 ? { attributes } : {}),
    ...(imageUrl !== null ? { imageUrl } : {}),
    ...(url ? { url } : {}),
    ...(currency !== null ? { currency } : {}),
  };
}

/** One variation → one NormalizedVariant, or null (skipped) with a warning. */
export function mapVariation(
  variation: WooVariation,
  warn: (message: string) => void,
): NormalizedVariant | null {
  // Non-published variation (disabled/draft) — not sellable, skip quietly.
  if (variation.status !== undefined && variation.status !== "publish") {
    return null;
  }
  const optionValues: Record<string, string> = {};
  for (const attr of variation.attributes ?? []) {
    const name = attr.name?.trim();
    const option = attr.option?.trim();
    // Empty option = an "Any <attribute>" catch-all; not a concrete value.
    if (!name || !option) continue;
    optionValues[name] = option;
  }
  if (Object.keys(optionValues).length === 0) {
    warn(
      `variation ${variation.id}: no concrete option values (an "Any …" catch-all) — skipped`,
    );
    return null;
  }
  const price = mapWooPrice(
    variation.regular_price,
    variation.sale_price,
    variation.price,
  );
  if (price === null) {
    warn(`variation ${variation.id}: no usable price — skipped`);
    return null;
  }
  const stockStatus = mapWooStockStatus(variation.stock_status);
  const imageUrl = featuredImageUrl(
    variation.image ? [variation.image] : undefined,
  );
  return {
    externalId: String(variation.id),
    ...(variation.sku?.trim() ? { sku: variation.sku.trim() } : {}),
    optionValues,
    price: price.price,
    compareAtPrice: price.compareAtPrice,
    ...(stockStatus !== undefined ? { stockStatus } : {}),
    stockQty: stockQty(variation.stock_quantity),
    ...(imageUrl !== null ? { imageUrl } : {}),
  };
}

/**
 * Map one WooCommerce product (+ its fetched variations for a variable product)
 * to a NormalizedProduct, or null when it must be skipped. Every skip calls
 * `warn` so the dispatcher's sync log surfaces the §11.2 "warning row".
 */
export function mapWooProduct(
  product: WooProduct,
  variations: WooVariation[] | null,
  currency: string | null,
  warn: (message: string) => void,
): NormalizedProduct | null {
  const type = (product.type ?? "simple").trim().toLowerCase();
  const label = `product ${product.id}${product.name ? ` "${product.name}"` : ""}`;

  const name = (product.name ?? "").trim();
  if (name === "") {
    warn(`${label}: missing name — skipped`);
    return null;
  }

  if (type === "grouped" || type === "external") {
    warn(`${label}: unsupported product type "${type}" — skipped (§11.2)`);
    return null;
  }

  if (type === "simple") {
    const price = mapWooPrice(
      product.regular_price,
      product.sale_price,
      product.price,
    );
    if (price === null) {
      warn(`${label}: no usable price — skipped`);
      return null;
    }
    const stockStatus = mapWooStockStatus(product.stock_status);
    const variant: NormalizedVariant = {
      ...(product.sku?.trim() ? { sku: product.sku.trim() } : {}),
      optionValues: {},
      price: price.price,
      compareAtPrice: price.compareAtPrice,
      ...(stockStatus !== undefined ? { stockStatus } : {}),
      stockQty: stockQty(product.stock_quantity),
    };
    return {
      ...commonFields(product, currency),
      productType: "simple",
      variants: [variant],
    };
  }

  if (type === "variable") {
    const variants: NormalizedVariant[] = [];
    for (const variation of variations ?? []) {
      const mapped = mapVariation(variation, warn);
      if (mapped) variants.push(mapped);
    }
    if (variants.length === 0) {
      warn(`${label}: variable product with no usable variations — skipped`);
      return null;
    }
    const options = mapProductOptions(product);
    return {
      ...commonFields(product, currency),
      productType: "variable",
      ...(options.length > 0 ? { options } : {}),
      variants,
    };
  }

  // Subscriptions, bundles, composites, and any other plugin type: log, skip.
  warn(`${label}: unmapped product type "${type}" — skipped (§11.2)`);
  return null;
}
