/**
 * Pure CS-Cart → NormalizedProduct mapping (§11.2). No HTTP, no DB — every
 * function is a pure transform so the (messy) mapping rules are unit-testable
 * with plain fixtures.
 *
 * CS-Cart is "the messiest of the three" (§11.2): it has TWO independent variant
 * mechanisms and we LOG anything we can't map rather than guess.
 *
 *  1. OPTION COMBINATIONS  — a product's inventory-tracked options generate
 *     `combinations`; each combination ({option_id: variant_id}) → one variant,
 *     resolved to option_values via the product's options; absolute price
 *     modifiers are applied, percentage modifiers are LOGGED and left unapplied.
 *  2. PRODUCT-VARIATION GROUPS — sibling products share a `variation_group_id`;
 *     they collapse to ONE NormalizedProduct whose variants are the members,
 *     with option_values drawn from each member's variation-feature values.
 *
 *  - `product_features` → product `attributes` (a feature_type "E" brand feature
 *    is lifted to `brand`); `list_price` → compare_at_price; `amount`/`tracking`
 *    → stock; store primary currency stamped upstream.
 *
 * KEY/VALUE NORMALIZATION: emits RAW display-cased names+values — the canonical
 * lowercase pass runs DOWNSTREAM in the shared normalizers, like the sibling
 * adapters.
 */
import type {
  NormalizedProduct,
  NormalizedStockStatus,
  NormalizedVariant,
} from "../types";
import type {
  CsCartCombination,
  CsCartFeature,
  CsCartFeatureVariant,
  CsCartImagePair,
  CsCartOption,
  CsCartOptionVariant,
  CsCartProduct,
  CsCartScalar,
} from "./types";

const MAX_DESCRIPTION = 10_000;

const MONEY_RE = /^\d{1,10}(\.\d{1,2})?$/;

/** numeric(12,2) string or null (same rule as the sibling adapters). */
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

function toNum(raw: CsCartScalar | undefined): number | null {
  if (raw === undefined || raw === null) return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

function str(raw: CsCartScalar | undefined | null): string {
  return raw === undefined || raw === null ? "" : String(raw).trim();
}

/** price/list_price → price/compare_at_price (list_price is the higher MSRP). */
export function mapCsCartPrice(
  price: unknown,
  listPrice: unknown,
): { price: string; compareAtPrice: string | null } | null {
  const current = toMoney(price);
  if (current === null) return null;
  const compare = toMoney(listPrice);
  if (compare !== null && Number(compare) > Number(current)) {
    return { price: current, compareAtPrice: compare };
  }
  return { price: current, compareAtPrice: null };
}

/** amount/tracking → variant stock. tracking "D" = not tracked (always sellable). */
export function mapStock(
  amount: CsCartScalar | undefined,
  tracking: string | undefined,
): { stockStatus: NormalizedStockStatus; stockQty: number | null } {
  const qty = toNum(amount);
  const tracked = tracking !== "D";
  if (!tracked) return { stockStatus: "in_stock", stockQty: qty };
  const inStock = qty !== null && qty > 0;
  return { stockStatus: inStock ? "in_stock" : "out_of_stock", stockQty: qty };
}

/** Light HTML → text so a CS-Cart HTML description fits products.description. */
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

function imageUrl(pair: CsCartImagePair | null | undefined): string | null {
  const path = pair?.detailed?.image_path?.trim() || pair?.icon?.image_path?.trim();
  return path ? path : null;
}

/** Feature `variants` may be a keyed object or an array — normalize to an array. */
export function featureVariantsArray(
  variants: CsCartFeature["variants"],
): CsCartFeatureVariant[] {
  if (Array.isArray(variants)) return variants;
  if (variants && typeof variants === "object") return Object.values(variants);
  return [];
}

/** Option `variants` may be a keyed object or an array — normalize to an array. */
export function optionVariantsArray(
  variants: CsCartOption["variants"],
): CsCartOptionVariant[] {
  if (Array.isArray(variants)) return variants;
  if (variants && typeof variants === "object") return Object.values(variants);
  return [];
}

/**
 * The chosen value of a select/brand feature (S/N/E): prefer the `variant` name,
 * else resolve `variant_id` against the feature's variants. Returns null when
 * nothing is selected.
 */
function selectedFeatureVariant(feature: CsCartFeature): string | null {
  const direct = feature.variant?.trim();
  if (direct) return direct;
  const chosenId = str(feature.variant_id);
  if (chosenId !== "") {
    for (const v of featureVariantsArray(feature.variants)) {
      if (str(v.variant_id) === chosenId) {
        const name = v.variant?.trim();
        if (name) return name;
      }
    }
  }
  return null;
}

/**
 * One feature → a display string, or null. Unknown feature types (and known
 * types that carry no extractable value) are LOGGED via `warn` — the §11.2
 * "log unmapped structures instead of guessing" rule. Group headers ("G") are
 * skipped silently (structural, not data).
 */
export function featureValueToString(
  feature: CsCartFeature,
  warn: (message: string) => void,
): string | null {
  const type = (feature.feature_type ?? "").trim().toUpperCase();
  const label = feature.description?.trim() || `feature ${str(feature.feature_id)}`;
  switch (type) {
    case "T":
    case "D": {
      const v = str(feature.value);
      return v !== "" ? v : null;
    }
    case "O":
    case "N": {
      // number features may carry the display value or an int.
      const v = str(feature.value) || str(feature.value_int);
      if (v !== "") return v;
      // "N" can also be a select-number with a variant.
      return selectedFeatureVariant(feature);
    }
    case "S":
    case "E":
      return selectedFeatureVariant(feature);
    case "M": {
      const names = featureVariantsArray(feature.variants)
        .map((v) => v.variant?.trim())
        .filter((n): n is string => !!n);
      return names.length > 0 ? names.join(", ") : null;
    }
    case "C": {
      const direct = feature.variant?.trim();
      if (direct) return direct;
      const raw = str(feature.value).toUpperCase();
      if (raw === "") return null;
      return raw === "Y" || raw === "1" ? "yes" : "no";
    }
    case "G":
      return null; // grouping header — not a value.
    default:
      warn(`${label}: unmapped feature_type "${feature.feature_type ?? ""}" — skipped`);
      return null;
  }
}

/** feature_id → its display name, from a product's features. */
function featureDescriptions(product: CsCartProduct): Map<string, string> {
  const out = new Map<string, string>();
  for (const [key, feature] of Object.entries(product.product_features ?? {})) {
    const id = str(feature.feature_id) || key;
    const name = feature.description?.trim();
    if (id && name) out.set(id, name);
  }
  return out;
}

/**
 * product_features → attributes. Variation features (their ids) are excluded
 * (they drive option_values instead). A single feature_type "E" brand feature is
 * lifted out into `brand` and reported via the returned `brand`.
 */
export function mapFeaturesToAttributes(
  product: CsCartProduct,
  excludeFeatureIds: Set<string>,
  warn: (message: string) => void,
): { attributes: Record<string, string>; brand?: string } {
  const attributes: Record<string, string> = {};
  let brand: string | undefined;
  for (const [key, feature] of Object.entries(product.product_features ?? {})) {
    const id = str(feature.feature_id) || key;
    if (excludeFeatureIds.has(id)) continue;
    const type = (feature.feature_type ?? "").trim().toUpperCase();
    const value = featureValueToString(feature, warn);
    if (value === null) continue;
    // CS-Cart "extended" (E) is the brand feature purpose — lift the first to brand.
    if (type === "E" && brand === undefined) {
      brand = value;
      continue;
    }
    const name = feature.description?.trim();
    if (name) attributes[name] = value;
  }
  return brand !== undefined ? { attributes, brand } : { attributes };
}

function commonFields(
  product: CsCartProduct,
  currency: string | null,
  attributes: Record<string, string>,
  brand: string | undefined,
): Omit<NormalizedProduct, "productType" | "variants"> {
  const description = htmlToText(product.full_description ?? product.short_description);
  const category = typeof product.category === "string" ? product.category.trim() : "";
  const image = imageUrl(product.main_pair);
  return {
    externalId: str(product.product_id),
    name: (product.product ?? "").trim(),
    ...(description !== null ? { description } : {}),
    ...(brand ? { brand } : {}),
    ...(category !== "" ? { category } : {}),
    ...(Object.keys(attributes).length > 0 ? { attributes } : {}),
    ...(image !== null ? { imageUrl: image } : {}),
    ...(currency !== null ? { currency } : {}),
  };
}

// ── Mechanism A: simple product (no purchasable options) ────────────────────

export function mapSimpleProduct(
  product: CsCartProduct,
  currency: string | null,
  warn: (message: string) => void,
): NormalizedProduct | null {
  const label = `product ${str(product.product_id)}`;
  if ((product.product ?? "").trim() === "") {
    warn(`${label}: missing name — skipped`);
    return null;
  }
  const price = mapCsCartPrice(product.price, product.list_price);
  if (price === null) {
    warn(`${label}: no usable price — skipped`);
    return null;
  }
  const { attributes, brand } = mapFeaturesToAttributes(product, new Set(), warn);
  const { stockStatus, stockQty } = mapStock(product.amount, product.tracking);
  const variant: NormalizedVariant = {
    ...(product.product_code?.trim() ? { sku: product.product_code.trim() } : {}),
    optionValues: {},
    price: price.price,
    compareAtPrice: price.compareAtPrice,
    stockStatus,
    stockQty,
  };
  return {
    ...commonFields(product, currency, attributes, brand),
    productType: "simple",
    variants: [variant],
  };
}

// ── Mechanism B: option combinations → one variant per combo ─────────────────

interface OptionIndexEntry {
  name: string;
  variants: Map<string, { name: string; modifier: number; modifierType: string }>;
}

/** Build option_id → {name, variant_id → {name, modifier}} for combination resolution. */
export function buildOptionIndex(options: CsCartOption[]): Map<string, OptionIndexEntry> {
  const index = new Map<string, OptionIndexEntry>();
  for (const opt of options) {
    const id = str(opt.option_id);
    const name = opt.option_name?.trim();
    if (id === "" || !name) continue;
    const variants = new Map<string, { name: string; modifier: number; modifierType: string }>();
    for (const v of optionVariantsArray(opt.variants)) {
      const vid = str(v.variant_id);
      const vname = v.variant_name?.trim();
      if (vid === "" || !vname) continue;
      variants.set(vid, {
        name: vname,
        modifier: toNum(v.modifier) ?? 0,
        modifierType: (v.modifier_type ?? "A").trim().toUpperCase(),
      });
    }
    index.set(id, { name, variants });
  }
  return index;
}

/** One combination → one variant. Applies absolute modifiers; logs percentage ones. */
export function mapCombinationVariant(
  combination: CsCartCombination,
  optionIndex: Map<string, OptionIndexEntry>,
  basePrice: number,
  compareBase: string | null,
  warn: (message: string) => void,
): NormalizedVariant | null {
  const hash = str(combination.combination_hash);
  const label = `combination ${hash || "?"}`;
  const optionValues: Record<string, string> = {};
  let priceAdj = 0;
  for (const [optId, varId] of Object.entries(combination.combination ?? {})) {
    const opt = optionIndex.get(String(optId));
    if (!opt) {
      warn(`${label}: unknown option ${optId} — pair skipped`);
      continue;
    }
    const variant = opt.variants.get(str(varId));
    if (!variant) {
      warn(`${label}: unknown variant ${varId} of option ${optId} — pair skipped`);
      continue;
    }
    optionValues[opt.name] = variant.name;
    if (variant.modifier !== 0) {
      if (variant.modifierType === "A") {
        priceAdj += variant.modifier;
      } else {
        warn(`${label}: percentage price modifier on "${opt.name}" not applied (§11.2 — no guessing)`);
      }
    }
  }
  if (Object.keys(optionValues).length === 0) {
    warn(`${label}: no resolvable option values — skipped`);
    return null;
  }
  const priceNum = basePrice + priceAdj;
  if (!Number.isFinite(priceNum) || priceNum < 0) {
    warn(`${label}: computed price ${priceNum} is invalid — skipped`);
    return null;
  }
  const price = priceNum.toFixed(2);
  const compareAtPrice = compareBase !== null && Number(compareBase) > priceNum ? compareBase : null;
  const { stockStatus, stockQty } = mapStock(combination.amount, "B");
  const externalId =
    hash || Object.entries(combination.combination ?? {}).map(([o, v]) => `${o}:${v}`).join("|");
  return {
    externalId,
    ...(combination.product_code?.trim() ? { sku: combination.product_code.trim() } : {}),
    optionValues,
    price,
    compareAtPrice,
    stockStatus,
    stockQty,
  };
}

export function mapCombinationProduct(
  product: CsCartProduct,
  options: CsCartOption[],
  combinations: CsCartCombination[],
  currency: string | null,
  warn: (message: string) => void,
): NormalizedProduct | null {
  const label = `product ${str(product.product_id)}`;
  if ((product.product ?? "").trim() === "") {
    warn(`${label}: missing name — skipped`);
    return null;
  }
  const base = toMoney(product.price);
  if (base === null) {
    warn(`${label}: combination product with no base price — skipped`);
    return null;
  }
  const compareBase = toMoney(product.list_price);
  const optionIndex = buildOptionIndex(options);

  const variants: NormalizedVariant[] = [];
  for (const combination of combinations) {
    const mapped = mapCombinationVariant(combination, optionIndex, Number(base), compareBase, warn);
    if (mapped !== null) variants.push(mapped);
  }
  if (variants.length === 0) {
    warn(`${label}: combination product with no usable combinations — skipped`);
    return null;
  }

  // Product options: the options actually used by the combinations, in index order.
  const optionOrder = [...optionIndex.values()];
  const productOptions: { name: string; values: string[] }[] = [];
  for (const entry of optionOrder) {
    const values: string[] = [];
    const seen = new Set<string>();
    for (const variant of variants) {
      const value = variant.optionValues?.[entry.name];
      if (value && !seen.has(value)) {
        seen.add(value);
        values.push(value);
      }
    }
    if (values.length > 0) productOptions.push({ name: entry.name, values });
  }

  const { attributes, brand } = mapFeaturesToAttributes(product, new Set(), warn);
  return {
    ...commonFields(product, currency, attributes, brand),
    productType: "variable",
    ...(productOptions.length > 0 ? { options: productOptions } : {}),
    variants,
  };
}

// ── Mechanism C: product-variation groups → children under one parent ────────

/** variation_feature_ids as string[] (array or comma-separated string). */
export function variationFeatureIds(product: CsCartProduct): string[] {
  const raw = product.variation_feature_ids;
  if (Array.isArray(raw)) return raw.map((x) => str(x)).filter((x) => x !== "");
  if (typeof raw === "string") {
    return raw.split(",").map((x) => x.trim()).filter((x) => x !== "");
  }
  return [];
}

/** The group id a product belongs to, or null when it is not a variation member. */
export function variationGroupId(product: CsCartProduct): string | null {
  const id = str(product.variation_group_id);
  return id !== "" && id !== "0" ? id : null;
}

/** Union the group's variation feature ids from members; derive from diffs if none are declared. */
function resolveVariationFeatureIds(
  members: CsCartProduct[],
  warn: (message: string) => void,
): string[] {
  const declared = new Set<string>();
  for (const m of members) for (const id of variationFeatureIds(m)) declared.add(id);
  if (declared.size > 0) return [...declared];

  // No declared ids — infer the features whose selected value differs across members.
  const values = new Map<string, Set<string>>();
  for (const m of members) {
    for (const [key, feature] of Object.entries(m.product_features ?? {})) {
      const id = str(feature.feature_id) || key;
      const v = selectedFeatureVariant(feature) ?? str(feature.value);
      if (!values.has(id)) values.set(id, new Set());
      if (v) values.get(id)!.add(v);
    }
  }
  const inferred = [...values.entries()].filter(([, set]) => set.size > 1).map(([id]) => id);
  if (inferred.length === 0) {
    warn(`variation group ${variationGroupId(members[0]!) ?? "?"}: no distinguishing features found`);
  }
  return inferred;
}

/**
 * One product-variation group → one NormalizedProduct. `members` are the active
 * sibling products sharing a variation_group_id; each becomes a variant, its
 * option_values drawn from the group's variation-feature values.
 */
export function mapVariationGroup(
  members: CsCartProduct[],
  currency: string | null,
  warn: (message: string) => void,
): NormalizedProduct | null {
  if (members.length === 0) return null;
  const groupId = variationGroupId(members[0]!) ?? "?";
  const featureIds = resolveVariationFeatureIds(members, warn);
  const featureIdSet = new Set(featureIds);

  // Choose the parent: the member the group points to, else the lowest product id.
  const parentId = str(members.find((m) => str(m.variation_parent_product_id) !== "" && str(m.variation_parent_product_id) !== "0")?.variation_parent_product_id);
  const sorted = [...members].sort((a, b) => (toNum(a.product_id) ?? 0) - (toNum(b.product_id) ?? 0));
  const parent = members.find((m) => str(m.product_id) === parentId) ?? sorted[0]!;
  if (parentId === "" || !members.some((m) => str(m.product_id) === parentId)) {
    warn(`variation group ${groupId}: parent not in active set — using product ${str(parent.product_id)}`);
  }

  const nameFor = new Map<string, string>();
  for (const m of members) for (const [id, name] of featureDescriptions(m)) if (!nameFor.has(id)) nameFor.set(id, name);

  const variants: NormalizedVariant[] = [];
  const optionValueSets = new Map<string, string[]>(); // feature name → ordered distinct values

  for (const member of sorted) {
    const price = mapCsCartPrice(member.price, member.list_price);
    if (price === null) {
      warn(`variation group ${groupId}: member ${str(member.product_id)} has no usable price — skipped`);
      continue;
    }
    const optionValues: Record<string, string> = {};
    for (const fid of featureIds) {
      const feature = member.product_features?.[fid];
      const name = nameFor.get(fid);
      const value = feature ? selectedFeatureVariant(feature) ?? featureValueToString(feature, warn) : null;
      if (!name || value === null) {
        warn(`variation group ${groupId}: member ${str(member.product_id)} missing feature ${fid} value`);
        continue;
      }
      optionValues[name] = value;
      if (!optionValueSets.has(name)) optionValueSets.set(name, []);
      const set = optionValueSets.get(name)!;
      if (!set.includes(value)) set.push(value);
    }
    const { stockStatus, stockQty } = mapStock(member.amount, member.tracking);
    variants.push({
      externalId: str(member.product_id),
      ...(member.product_code?.trim() ? { sku: member.product_code.trim() } : {}),
      optionValues,
      price: price.price,
      compareAtPrice: price.compareAtPrice,
      stockStatus,
      stockQty,
    });
  }

  if (variants.length === 0) {
    warn(`variation group ${groupId}: no usable members — skipped`);
    return null;
  }
  if ((parent.product ?? "").trim() === "") {
    warn(`variation group ${groupId}: parent product ${str(parent.product_id)} has no name — skipped`);
    return null;
  }

  const { attributes, brand } = mapFeaturesToAttributes(parent, featureIdSet, warn);
  const options = [...optionValueSets.entries()].map(([name, values]) => ({ name, values }));

  // A single-member group with no distinguishing feature is really a simple product.
  const firstVariant = variants[0]!;
  const isSimple = variants.length === 1 && Object.keys(firstVariant.optionValues ?? {}).length === 0;
  if (isSimple) {
    return {
      ...commonFields(parent, currency, attributes, brand),
      productType: "simple",
      variants: [{ ...firstVariant, optionValues: {} }],
    };
  }
  return {
    ...commonFields(parent, currency, attributes, brand),
    productType: "variable",
    ...(options.length > 0 ? { options } : {}),
    variants,
  };
}
