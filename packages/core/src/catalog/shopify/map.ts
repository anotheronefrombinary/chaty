/**
 * Pure Shopify → NormalizedProduct mapping (§11.2). No HTTP, no DB — every
 * function is a pure transform so the mapping rules are unit-testable with plain
 * fixtures.
 *
 * §11.2 mapping (nearly 1:1):
 *  - product `options`                         → product `options`;
 *  - variant `selectedOptions`                 → variant `option_values`;
 *  - `compareAtPrice`                          → `compare_at_price`;
 *  - `inventoryQuantity`/`availableForSale`    → variant stock;
 *  - shop `currencyCode`                       → currency (stamped upstream);
 *  - `metafields`                              → product `attributes`;
 *  - `vendor` → brand, taxonomy `category`/`productType` → category.
 *
 * KEY/VALUE NORMALIZATION: this adapter emits RAW display-cased option/attribute
 * names+values — the canonical lowercase pass (+ `_display` copies §11.2 wants)
 * is done DOWNSTREAM by the shared normalizers the dispatcher runs, exactly like
 * the WooCommerce adapter. Normalizing here would double-apply.
 */
import type {
  NormalizedProduct,
  NormalizedStockStatus,
  NormalizedVariant,
} from "../types";
import type {
  ShopifyMetafieldNode,
  ShopifyOption,
  ShopifyProductNode,
  ShopifyVariantNode,
} from "./types";

/** products.description is text(≤10 000). */
const MAX_DESCRIPTION = 10_000;

/** The default single-option Shopify assigns to a product with no real options. */
const DEFAULT_OPTION_NAME = "title";
const DEFAULT_OPTION_VALUE = "default title";

/**
 * numeric(12,2) string or null. Shopify Money scalars are already plain decimal
 * strings ("19.99"). Canonical money form is taken as-is; anything else (extra
 * decimals, integers) is coerced via toFixed(2) so one odd price never fails the
 * whole product. Empty / non-numeric / negative → null (no price).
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
 * §11.2: compareAtPrice → compare_at_price. Shopify `price` is the current
 * selling price and `compareAtPrice` the struck-through original. A genuine
 * discount (compareAt strictly above price) keeps price in `price` and the
 * original in `compareAtPrice`; otherwise there is no compare-at. Returns null
 * when no usable price exists — the caller skips/warns rather than inventing one.
 */
export function mapShopifyPrice(
  price: unknown,
  compareAtPrice: unknown,
): { price: string; compareAtPrice: string | null } | null {
  const current = toMoney(price);
  if (current === null) return null;
  const compare = toMoney(compareAtPrice);
  if (compare !== null && Number(compare) > Number(current)) {
    return { price: current, compareAtPrice: compare };
  }
  return { price: current, compareAtPrice: null };
}

/**
 * §11.2: inventoryQuantity/availableForSale → variant stock. `availableForSale`
 * drives the tri-state (it already accounts for untracked/oversellable items);
 * an absent flag returns undefined → the product service derives status from
 * quantity instead.
 */
export function mapShopifyStockStatus(
  availableForSale: boolean | null | undefined,
): NormalizedStockStatus | undefined {
  if (availableForSale === true) return "in_stock";
  if (availableForSale === false) return "out_of_stock";
  return undefined;
}

function stockQty(raw: number | null | undefined): number | null {
  return typeof raw === "number" && Number.isFinite(raw) ? raw : null;
}

/**
 * §3: Shopify `inventoryPolicy` → our optional backorder policy. CONTINUE is
 * oversellable (allow), DENY stops at 0 (deny); absent stays undefined so the
 * value is persisted NULL (inherit tenant setting — never defaulted, §3).
 */
export function mapInventoryPolicy(
  raw: "DENY" | "CONTINUE" | null | undefined,
): "deny" | "allow" | undefined {
  if (raw === "CONTINUE") return "allow";
  if (raw === "DENY") return "deny";
  return undefined;
}

/**
 * §3: Shopify measurement weight → integer grams. GRAMS→×1, KILOGRAMS→×1000,
 * POUNDS→×453.59237, OUNCES→×28.349523125 (rounded). An unknown/absent unit or a
 * non-numeric/negative value → null (no guessing — Shopify always reports a unit).
 */
export function shopifyWeightToGrams(
  value: number | null | undefined,
  unit: string | null | undefined,
): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  switch ((unit ?? "").trim().toUpperCase()) {
    case "GRAMS":
      return Math.round(value);
    case "KILOGRAMS":
      return Math.round(value * 1000);
    case "POUNDS":
      return Math.round(value * 453.59237);
    case "OUNCES":
      return Math.round(value * 28.349523125);
    default:
      return null;
  }
}

/**
 * Extract the numeric id from a Shopify gid ("gid://shopify/Product/123" → "123").
 * Falls back to the raw string when it is not a recognizable gid.
 */
export function gidToId(gid: string | null | undefined): string {
  if (typeof gid !== "string" || gid === "") return "";
  const tail = gid.split("/").pop();
  return tail && tail.trim() !== "" ? tail.trim() : gid;
}

/** Shopify `description` is already plain text; trim + cap for products.description. */
export function cleanDescription(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const text = raw.replace(/\s+/g, " ").trim();
  if (text === "") return null;
  return text.length > MAX_DESCRIPTION ? text.slice(0, MAX_DESCRIPTION) : text;
}

/** Metafield types whose `value` is a plain human-readable scalar we can surface as an attribute. */
const SCALAR_METAFIELD_TYPES = new Set([
  "single_line_text_field",
  "multi_line_text_field",
  "number_integer",
  "number_decimal",
  "boolean",
  "rating",
  "date",
  "date_time",
  "url",
  "money",
  "color",
  "weight",
  "volume",
  "dimension",
]);

/** Parse a list.* metafield value ("[\"a\",\"b\"]") into a joined string, else null. */
function listMetafieldValue(value: string): string | null {
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return null;
    const parts = parsed
      .map((p) => (typeof p === "string" ? p.trim() : typeof p === "number" || typeof p === "boolean" ? String(p) : ""))
      .filter((p) => p !== "");
    return parts.length > 0 ? parts.join(", ") : null;
  } catch {
    return null;
  }
}

/**
 * §11.2: metafields → attributes. Only scalar/list-scalar typed metafields map
 * cleanly (reference/JSON types carry gids or blobs, not display values, and are
 * skipped). Key is the bare metafield `key`; last write wins on a collision.
 */
export function mapMetafields(nodes: ShopifyMetafieldNode[] | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const meta of nodes ?? []) {
    const key = meta.key?.trim();
    const type = meta.type?.trim() ?? "";
    const rawValue = meta.value;
    if (!key || typeof rawValue !== "string") continue;
    const value = rawValue.trim();
    if (value === "") continue;
    if (SCALAR_METAFIELD_TYPES.has(type)) {
      out[key] = value;
    } else if (type.startsWith("list.")) {
      const joined = listMetafieldValue(value);
      if (joined !== null) out[key] = joined;
    }
    // reference / json / other types: not a display attribute — skipped.
  }
  return out;
}

/** product.options → product options ([{name, values}]); drops the default Title option. */
function mapProductOptions(options: ShopifyOption[] | undefined): { name: string; values: string[] }[] {
  const out: { name: string; values: string[] }[] = [];
  for (const opt of options ?? []) {
    const name = opt.name?.trim();
    if (!name) continue;
    const values = (opt.optionValues ?? [])
      .map((v) => (typeof v.name === "string" ? v.name.trim() : ""))
      .filter((v) => v !== "");
    // The synthetic "Title: Default Title" option carries no real choice.
    if (
      name.toLowerCase() === DEFAULT_OPTION_NAME &&
      values.length === 1 &&
      values[0]!.toLowerCase() === DEFAULT_OPTION_VALUE
    ) {
      continue;
    }
    if (values.length === 0) continue;
    out.push({ name, values });
  }
  return out;
}

/** selectedOptions → { name: value }; drops empties and the synthetic Title/Default Title pair. */
function variantOptionValues(variant: ShopifyVariantNode): Record<string, string> {
  const out: Record<string, string> = {};
  for (const sel of variant.selectedOptions ?? []) {
    const name = sel.name?.trim();
    const value = sel.value?.trim();
    if (!name || !value) continue;
    if (name.toLowerCase() === DEFAULT_OPTION_NAME && value.toLowerCase() === DEFAULT_OPTION_VALUE) {
      continue;
    }
    out[name] = value;
  }
  return out;
}

function variantImageUrl(variant: ShopifyVariantNode): string | null {
  const url = variant.image?.url?.trim();
  return url ? url : null;
}

/**
 * One variant → one NormalizedVariant, or null (skipped) with a warning.
 * `simple` drops option_values (a simple product's default variant carries none).
 */
export function mapVariant(
  variant: ShopifyVariantNode,
  simple: boolean,
  warn: (message: string) => void,
): NormalizedVariant | null {
  const price = mapShopifyPrice(variant.price, variant.compareAtPrice);
  if (price === null) {
    warn(`variant ${gidToId(variant.id)}: no usable price — skipped`);
    return null;
  }
  const optionValues = simple ? {} : variantOptionValues(variant);
  const stockStatus = mapShopifyStockStatus(variant.availableForSale);
  const imageUrl = variantImageUrl(variant);
  const barcode = variant.barcode?.trim();
  const backorderPolicy = mapInventoryPolicy(variant.inventoryPolicy);
  const weightG = shopifyWeightToGrams(
    variant.inventoryItem?.measurement?.weight?.value,
    variant.inventoryItem?.measurement?.weight?.unit,
  );
  return {
    externalId: gidToId(variant.id),
    ...(variant.sku?.trim() ? { sku: variant.sku.trim() } : {}),
    optionValues,
    price: price.price,
    compareAtPrice: price.compareAtPrice,
    ...(stockStatus !== undefined ? { stockStatus } : {}),
    stockQty: stockQty(variant.inventoryQuantity),
    ...(imageUrl !== null ? { imageUrl } : {}),
    ...(barcode ? { barcode } : {}),
    ...(backorderPolicy !== undefined ? { backorderPolicy } : {}),
    ...(weightG !== null ? { weightG } : {}),
  };
}

/** §3: Shopify collections → FLAT categories ({name, externalId}); no tree. */
function mapCollections(product: ShopifyProductNode): NonNullable<NormalizedProduct["categories"]> {
  const out: NonNullable<NormalizedProduct["categories"]> = [];
  for (const c of product.collections ?? []) {
    const name = c.title?.trim();
    if (!name) continue;
    const externalId = gidToId(c.id);
    out.push({ name, ...(externalId ? { externalId } : {}) });
  }
  return out;
}

/** §3: product tags → tag name strings (dropping empties). */
function mapTags(product: ShopifyProductNode): string[] {
  const out: string[] = [];
  for (const t of product.tags ?? []) {
    const name = typeof t === "string" ? t.trim() : "";
    if (name) out.push(name);
  }
  return out;
}

/**
 * §3: media → ordered images[]. position = array order (first = featured). Media
 * is an interface — only MediaImage nodes carry an `image`; the rest are skipped.
 */
function buildImages(product: ShopifyProductNode): NonNullable<NormalizedProduct["images"]> {
  const out: NonNullable<NormalizedProduct["images"]> = [];
  for (const m of product.media ?? []) {
    const url = m.image?.url?.trim();
    if (!url) continue;
    const alt = m.image?.altText?.trim();
    out.push({ url, position: out.length, ...(alt ? { alt } : {}) });
  }
  return out;
}

function commonFields(
  product: ShopifyProductNode,
  currency: string | null,
): Omit<NormalizedProduct, "productType" | "variants"> {
  const description = cleanDescription(product.description);
  const brand = product.vendor?.trim();
  const category = product.category?.name?.trim() || product.productType?.trim();
  const imageUrl = product.featuredImage?.url?.trim();
  const url = product.onlineStoreUrl?.trim();
  const attributes = mapMetafields(product.metafields?.edges?.map((e) => e.node));
  const categories = mapCollections(product);
  const tags = mapTags(product);
  const images = buildImages(product);
  const slug = product.handle?.trim();
  return {
    externalId: gidToId(product.id),
    name: (product.title ?? "").trim(),
    ...(description !== null ? { description } : {}),
    ...(brand ? { brand } : {}),
    ...(category ? { category } : {}),
    ...(imageUrl ? { imageUrl } : {}),
    ...(url ? { url } : {}),
    ...(Object.keys(attributes).length > 0 ? { attributes } : {}),
    ...(currency !== null ? { currency } : {}),
    ...(categories.length > 0 ? { categories } : {}),
    ...(tags.length > 0 ? { tags } : {}),
    ...(images.length > 0 ? { images } : {}),
    ...(slug ? { seo: { slug } } : {}),
  };
}

/**
 * Map one Shopify product (+ its fully-paginated variants) to a NormalizedProduct,
 * or null when it must be skipped. Every skip calls `warn` so the dispatcher's
 * sync log surfaces the §11.2 warning row.
 */
export function mapShopifyProduct(
  product: ShopifyProductNode,
  variants: ShopifyVariantNode[],
  currency: string | null,
  warn: (message: string) => void,
): NormalizedProduct | null {
  const label = `product ${gidToId(product.id)}${product.title ? ` "${product.title}"` : ""}`;

  const name = (product.title ?? "").trim();
  if (name === "") {
    warn(`${label}: missing title — skipped`);
    return null;
  }
  // The query filters status:active; defend against a stale non-active row anyway.
  if (product.status !== undefined && product.status.toUpperCase() !== "ACTIVE") {
    warn(`${label}: status "${product.status}" is not ACTIVE — skipped`);
    return null;
  }
  if (variants.length === 0) {
    warn(`${label}: no variants — skipped`);
    return null;
  }

  // Trust the explicit flag; only infer from variant count when it is absent.
  const simple =
    product.hasOnlyDefaultVariant === true ||
    (product.hasOnlyDefaultVariant === undefined && variants.length === 1);

  if (simple) {
    // A simple product has exactly one purchasable price; take the first variant.
    const mapped = mapVariant(variants[0]!, true, warn);
    if (mapped === null) {
      warn(`${label}: no usable price — skipped`);
      return null;
    }
    return {
      ...commonFields(product, currency),
      productType: "simple",
      variants: [mapped],
    };
  }

  const mappedVariants: NormalizedVariant[] = [];
  for (const variant of variants) {
    const mapped = mapVariant(variant, false, warn);
    if (mapped !== null) mappedVariants.push(mapped);
  }
  if (mappedVariants.length === 0) {
    warn(`${label}: variable product with no usable variants — skipped`);
    return null;
  }
  const options = mapProductOptions(product.options);
  return {
    ...commonFields(product, currency),
    productType: "variable",
    ...(options.length > 0 ? { options } : {}),
    variants: mappedVariants,
  };
}
