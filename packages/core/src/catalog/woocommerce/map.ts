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
  WooCategory,
  WooImage,
  WooProduct,
  WooVariation,
} from "./types";

/**
 * Per-sync context threaded into the mapper by the adapter: the fetched category
 * set (id → term, for parent resolution) and the store's measurement units.
 */
export interface WooMapContext {
  categoryById?: Map<number, WooCategory>;
  weightUnit?: string;
  dimensionUnit?: string;
}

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
 * §3 base-price remap — SUPERSEDES SPEC §11.2's "regular_price/sale_price →
 * compare_at_price/price" for window-capable platforms. `price` MUST carry the
 * REGULAR price; the sale lives ONLY in salePrice(+window) — NEVER the sale
 * price into the base price (an expired window could never restore the regular
 * price, and min(price, sale) would double-discount). compareAtPrice is NO
 * LONGER synthesized from regular-vs-sale (emit null — Woo has no distinct
 * MSRP field); display markdown derives at read time from effective < price
 * (the §4 onSale flag).
 */
export function mapWooPrice(
  regularPrice: unknown,
  salePrice: unknown,
  currentPrice: unknown,
  dates?: { fromGmt?: string | null; from?: string | null; toGmt?: string | null; to?: string | null },
): {
  price: string;
  salePrice: string | null;
  saleStartsAt: Date | null;
  saleEndsAt: Date | null;
} | null {
  const regular = toMoney(regularPrice);
  const sale = toMoney(salePrice);
  const current = toMoney(currentPrice);
  const base = regular ?? current ?? sale;
  if (base === null) return null; // no usable price — caller skips + warns
  const saleBelow = sale !== null && Number(sale) < Number(base) ? sale : null;
  const parse = (gmt?: string | null, local?: string | null): Date | null => {
    const raw = (gmt ?? local ?? "").trim();
    if (raw === "") return null;
    const d = new Date(gmt ? raw + "Z" : raw); // *_gmt fields are UTC without zone suffix
    return Number.isNaN(d.getTime()) ? null : d;
  };
  return {
    price: base,
    salePrice: saleBelow,
    saleStartsAt: saleBelow ? parse(dates?.fromGmt, dates?.from) : null,
    saleEndsAt: saleBelow ? parse(dates?.toGmt, dates?.to) : null,
  };
}

/** A finite non-negative number from a Woo decimal string, else null. */
function numeric(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim();
  if (s === "") return null;
  const n = Number(s);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * Store weight → integer grams. kg→×1000, g→×1, lbs→×453.59237, oz→×28.349523125
 * (rounded); an unrecognized unit is treated as the WooCommerce default (kg).
 * Non-numeric → null.
 */
export function wooWeightToGrams(raw: unknown, unit: string | undefined | null): number | null {
  const n = numeric(raw);
  if (n === null) return null;
  switch ((unit ?? "kg").trim().toLowerCase()) {
    case "g":
      return Math.round(n);
    case "lbs":
      return Math.round(n * 453.59237);
    case "oz":
      return Math.round(n * 28.349523125);
    case "kg":
    default:
      return Math.round(n * 1000);
  }
}

/**
 * Store dimension → integer millimetres. cm→×10, m→×1000, mm→×1, in→×25.4,
 * yd→×914.4 (rounded); an unrecognized unit is treated as the default (cm).
 * Non-numeric → null.
 */
export function wooDimensionToMm(raw: unknown, unit: string | undefined | null): number | null {
  const n = numeric(raw);
  if (n === null) return null;
  switch ((unit ?? "cm").trim().toLowerCase()) {
    case "mm":
      return Math.round(n);
    case "m":
      return Math.round(n * 1000);
    case "in":
      return Math.round(n * 25.4);
    case "yd":
      return Math.round(n * 914.4);
    case "cm":
    default:
      return Math.round(n * 10);
  }
}

/**
 * Woo `backorders` → our optional backorder policy. `yes`/`notify` are
 * purchasable-when-out (allow); `no` denies; anything else stays undefined so
 * the value is persisted NULL (inherit tenant setting — never defaulted, §3).
 */
export function mapBackorderPolicy(raw: unknown): "deny" | "allow" | undefined {
  switch (String(raw ?? "").trim().toLowerCase()) {
    case "yes":
    case "notify":
      return "allow";
    case "no":
      return "deny";
    default:
      return undefined;
  }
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

/** Product `categories[]` → typed refs carrying external/parent ids (§3). */
function mapCategories(
  product: WooProduct,
  ctx: WooMapContext | undefined,
): NonNullable<NormalizedProduct["categories"]> {
  const out: NonNullable<NormalizedProduct["categories"]> = [];
  for (const cat of product.categories ?? []) {
    const name = cat.name?.trim();
    if (!name || cat.id === undefined) {
      if (name) out.push({ name });
      continue;
    }
    const parent = ctx?.categoryById?.get(cat.id)?.parent ?? cat.parent;
    out.push({
      name,
      externalId: String(cat.id),
      ...(parent !== undefined && parent !== 0 ? { parentExternalId: String(parent) } : {}),
    });
  }
  return out;
}

/** Product `tags[]` → tag name strings. */
function mapTags(product: WooProduct): string[] {
  const out: string[] = [];
  for (const tag of product.tags ?? []) {
    const name = tag.name?.trim();
    if (name) out.push(name);
  }
  return out;
}

/** Native brand (brands[0]) as a typed ref for the §3 brand table. */
function mapBrandRef(product: WooProduct): { name: string; externalId?: string } | undefined {
  for (const b of product.brands ?? []) {
    const name = b.name?.trim();
    if (name) {
      return b.id !== undefined ? { name, externalId: String(b.id) } : { name };
    }
  }
  return undefined;
}

/** average_rating/rating_count → rating, only when at least one rating exists. */
function mapRating(product: WooProduct): { avg: number; count: number } | undefined {
  const count = typeof product.rating_count === "number" ? product.rating_count : 0;
  if (!Number.isFinite(count) || count <= 0) return undefined;
  const avg = Number(String(product.average_rating ?? "").trim());
  if (!Number.isFinite(avg)) return undefined;
  return { avg, count };
}

function commonFields(
  product: WooProduct,
  currency: string | null,
  ctx: WooMapContext | undefined,
): Omit<NormalizedProduct, "productType" | "variants"> {
  const description = htmlToText(product.description ?? product.short_description);
  const brand = mapBrand(product);
  const category = firstCategory(product);
  const imageUrl = featuredImageUrl(product.images);
  const url = product.permalink?.trim();
  const attributes = mapProductAttributes(product);
  const categories = mapCategories(product, ctx);
  const tags = mapTags(product);
  const brandRef = mapBrandRef(product);
  const rating = mapRating(product);
  const slug = product.slug?.trim();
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
    ...(categories.length > 0 ? { categories } : {}),
    ...(tags.length > 0 ? { tags } : {}),
    ...(brandRef !== undefined ? { brandRef } : {}),
    ...(rating !== undefined ? { rating } : {}),
    ...(product.sold_individually === true ? { soldIndividually: true } : {}),
    ...(slug ? { seo: { slug } } : {}),
  };
}

/**
 * Combined ordered images: product images first (position = array index), then
 * each variation's image appended with its `variantExternalId` — position stays
 * the array index so the dispatcher can link variant images by position.
 */
function buildImages(
  product: WooProduct,
  variations: WooVariation[] | null,
): NonNullable<NormalizedProduct["images"]> {
  const out: NonNullable<NormalizedProduct["images"]> = [];
  const push = (img: WooImage | undefined, variantExternalId?: string): void => {
    const url = img?.src?.trim();
    if (!url) return;
    const alt = img?.alt?.trim();
    out.push({
      url,
      position: out.length,
      ...(alt ? { alt } : {}),
      ...(variantExternalId ? { variantExternalId } : {}),
    });
  };
  for (const img of product.images ?? []) push(img);
  for (const variation of variations ?? []) {
    if (variation.image) push(variation.image, String(variation.id));
  }
  return out;
}

/** upsell/cross-sell/grouped id lists → typed relation refs (§3 second pass). */
function buildRelations(product: WooProduct): NonNullable<NormalizedProduct["relations"]> {
  const out: NonNullable<NormalizedProduct["relations"]> = [];
  const add = (ids: number[] | undefined, type: "upsell" | "cross_sell" | "grouped_child"): void => {
    for (const id of ids ?? []) {
      if (typeof id === "number" && Number.isFinite(id)) {
        out.push({ type, externalId: String(id) });
      }
    }
  };
  add(product.upsell_ids, "upsell");
  add(product.cross_sell_ids, "cross_sell");
  add(product.grouped_products, "grouped_child");
  return out;
}

/**
 * The §3 physical/identity fields shared by a product's default variant and each
 * variation: weight/dimensions converted to integer g/mm in store units, the
 * backorder policy, and the barcode. Only defined values are spread in.
 */
function variantPhysical(
  src: {
    weight?: string;
    dimensions?: { length?: string; width?: string; height?: string };
    backorders?: string;
    global_unique_id?: string;
  },
  ctx: WooMapContext | undefined,
): Partial<NormalizedVariant> {
  const out: Partial<NormalizedVariant> = {};
  const weightG = wooWeightToGrams(src.weight, ctx?.weightUnit);
  if (weightG !== null) out.weightG = weightG;
  const lengthMm = wooDimensionToMm(src.dimensions?.length, ctx?.dimensionUnit);
  if (lengthMm !== null) out.lengthMm = lengthMm;
  const widthMm = wooDimensionToMm(src.dimensions?.width, ctx?.dimensionUnit);
  if (widthMm !== null) out.widthMm = widthMm;
  const heightMm = wooDimensionToMm(src.dimensions?.height, ctx?.dimensionUnit);
  if (heightMm !== null) out.heightMm = heightMm;
  const backorderPolicy = mapBackorderPolicy(src.backorders);
  if (backorderPolicy !== undefined) out.backorderPolicy = backorderPolicy;
  const barcode = src.global_unique_id?.trim();
  if (barcode) out.barcode = barcode;
  return out;
}

/** One variation → one NormalizedVariant, or null (skipped) with a warning. */
export function mapVariation(
  variation: WooVariation,
  warn: (message: string) => void,
  ctx?: WooMapContext,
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
    {
      fromGmt: variation.date_on_sale_from_gmt ?? null,
      from: variation.date_on_sale_from ?? null,
      toGmt: variation.date_on_sale_to_gmt ?? null,
      to: variation.date_on_sale_to ?? null,
    },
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
    salePrice: price.salePrice,
    saleStartsAt: price.saleStartsAt,
    saleEndsAt: price.saleEndsAt,
    compareAtPrice: null,
    ...(stockStatus !== undefined ? { stockStatus } : {}),
    stockQty: stockQty(variation.stock_quantity),
    ...(imageUrl !== null ? { imageUrl } : {}),
    ...variantPhysical(variation, ctx),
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
  ctx?: WooMapContext,
): NormalizedProduct | null {
  const type = (product.type ?? "simple").trim().toLowerCase();
  const label = `product ${product.id}${product.name ? ` "${product.name}"` : ""}`;

  const name = (product.name ?? "").trim();
  if (name === "") {
    warn(`${label}: missing name — skipped`);
    return null;
  }

  const relations = buildRelations(product);
  const images = buildImages(product, type === "variable" ? variations : null);
  const withGrowth = (
    base: Omit<NormalizedProduct, "productType" | "variants">,
  ): Omit<NormalizedProduct, "productType" | "variants"> => ({
    ...base,
    ...(images.length > 0 ? { images } : {}),
    ...(relations.length > 0 ? { relations } : {}),
  });

  // Grouped: no own variants — its children come through grouped_child relations
  // (the dispatcher holds it out for the second pass, §3). No children → nothing
  // to sell, skip with a warning (as today).
  if (type === "grouped") {
    const groupedChildren = relations.filter((r) => r.type === "grouped_child");
    if (groupedChildren.length === 0) {
      warn(`${label}: grouped product with no grouped_products — skipped (§3)`);
      return null;
    }
    return {
      ...withGrowth(commonFields(product, currency, ctx)),
      productType: "simple",
      variants: [],
    };
  }

  if (type === "simple" || type === "external") {
    const price = mapWooPrice(product.regular_price, product.sale_price, product.price, {
      fromGmt: product.date_on_sale_from_gmt ?? null,
      from: product.date_on_sale_from ?? null,
      toGmt: product.date_on_sale_to_gmt ?? null,
      to: product.date_on_sale_to ?? null,
    });
    if (price === null) {
      // A price-less external product is skipped with a warning — a 0.00
      // fallback is forbidden (§3); a simple product likewise needs a price.
      warn(`${label}: no usable price — skipped`);
      return null;
    }
    const stockStatus = mapWooStockStatus(product.stock_status);
    const variant: NormalizedVariant = {
      ...(product.sku?.trim() ? { sku: product.sku.trim() } : {}),
      optionValues: {},
      price: price.price,
      salePrice: price.salePrice,
      saleStartsAt: price.saleStartsAt,
      saleEndsAt: price.saleEndsAt,
      compareAtPrice: null,
      ...(stockStatus !== undefined ? { stockStatus } : {}),
      stockQty: stockQty(product.stock_quantity),
      ...variantPhysical(product, ctx),
    };
    if (type === "external") {
      const externalUrl = product.external_url?.trim();
      const buttonText = product.button_text?.trim();
      return {
        ...withGrowth(commonFields(product, currency, ctx)),
        productType: "external",
        ...(externalUrl ? { externalUrl } : {}),
        ...(buttonText ? { buttonText } : {}),
        variants: [variant],
      };
    }
    return {
      ...withGrowth(commonFields(product, currency, ctx)),
      productType: "simple",
      variants: [variant],
    };
  }

  if (type === "variable") {
    const variants: NormalizedVariant[] = [];
    for (const variation of variations ?? []) {
      const mapped = mapVariation(variation, warn, ctx);
      if (mapped) variants.push(mapped);
    }
    if (variants.length === 0) {
      warn(`${label}: variable product with no usable variations — skipped`);
      return null;
    }
    const options = mapProductOptions(product);
    return {
      ...withGrowth(commonFields(product, currency, ctx)),
      productType: "variable",
      ...(options.length > 0 ? { options } : {}),
      variants,
    };
  }

  // Subscriptions, bundles, composites, and any other plugin type: log, skip.
  warn(`${label}: unmapped product type "${type}" — skipped (§11.2)`);
  return null;
}
