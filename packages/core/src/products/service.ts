/**
 * Product domain services — SPEC §3's ONE write path.
 *
 * Invariants enforced here (and nowhere else, so they cannot drift):
 *  - every product has ≥1 variant; a simple product's single input IS the
 *    default '{}' variant, inserted in the same transaction as the parent;
 *  - price_min/price_max are recomputed from ACTIVE variants on EVERY
 *    variant write (they are range-filter fields, never displayed — §4);
 *  - attribute keys AND values are normalized to the canonical lowercase
 *    jsonb (with *_display copies when casing differs), option_values
 *    likewise (§11.2);
 *  - currency is stamped from tenant settings.currency on every manual/CSV
 *    write — there is no default, nothing silently becomes USD (§11.2).
 *
 * Every function opens its own withTenant transaction (SPEC §3 item 2); the
 * caller passes tenantId. Hand-written tenant_id predicates remain in every
 * query as belt-and-suspenders on top of RLS (iron rule 4).
 */
import {
  dangerouslyCrossTenantDb,
  products,
  productVariants,
  tenants,
  withTenant,
  type TenantTx,
} from "@chaty/db";
import { z } from "zod";
import { syncProductPointerBestEffort } from "../ingest/pointer";
import { enqueueTranslateBestEffort } from "../translations";
import { refreshTenantToolDescBestEffort } from "./tool-desc";
import { CoreError, translateDbError } from "./errors";
import {
  canonicalOptionSignature,
  normalizeAttributes,
  normalizeOptions,
  normalizeOptionValues,
  orPrefixTsquery,
  toStringRecord,
} from "./normalize";
import { drizzleOperators, type Operators, type SqlExpr } from "./operators";
import { effectiveUnitPrice, priceBounds, type EffectiveTier } from "../pricing";
import { moneyToCents, centsToMoney } from "../orders/money";
import { resolveCategoryFilter } from "../taxonomy/categories";
import {
  createProductInputSchema,
  listProductsQuerySchema,
  updateProductInputSchema,
  type VariantInput,
} from "./schemas";

export type ProductRecord = typeof products.$inferSelect;
export type ProductVariantRecord = typeof productVariants.$inferSelect;

export type RelationType =
  | "upsell"
  | "cross_sell"
  | "related"
  | "grouped_child"
  | "bundle_item";

export interface CategoryLink {
  categoryId: string;
  name: string;
  slug: string;
  isPrimary: boolean;
}
export interface ProductImageView {
  id: string;
  url: string;
  alt: string | null;
  variantId: string | null;
  position: number;
}
export interface ProductRelationView {
  relatedProductId: string;
  relatedProductName: string;
  relation: RelationType;
  position: number;
  qty: number | null;
  source: string;
}
export interface VariantTier {
  minQty: number;
  unitPrice: string;
  currency: string;
}
/**
 * A stored variant enriched at read time with its qty tiers and — computed via
 * the §2 pricing engine — the effective-now unit price and sale flag.
 * `effectivePrice`/`onSale` are the canonical field names Plan B resolves to;
 * a null engine result serializes as `effectivePrice: null, onSale: false`.
 */
export interface VariantWithExtras extends ProductVariantRecord {
  tiers: VariantTier[];
  effectivePrice: string | null;
  onSale: boolean;
}

/**
 * `images`/`relations` carry CONTENT only on the DETAIL payload
 * (fetchProductWithVariants); listProducts leaves them EMPTY (the LIST payload
 * excludes them, same as today — except the existing imageUrl denorm).
 * `categoryLinks`/`tagIds` are populated on both.
 */
/**
 * Effective-now display range (§2/§7): the min/max of the active variants'
 * server-computed `effectivePrice` (a SELECTION of already-computed money
 * strings — never client arithmetic). `null` when no active variant has a
 * parseable effective price. This is the authoritative source for the admin
 * list/detail price column; the Plan-B `displayPriceRange` fallback (which
 * derives the same value from the per-variant `effectivePrice` fields) is now
 * belt-and-suspenders rather than load-bearing.
 */
export interface PriceRange {
  min: string;
  max: string;
}

export interface ProductWithVariants extends ProductRecord {
  variants: VariantWithExtras[];
  categoryLinks: CategoryLink[];
  tagIds: string[];
  images: ProductImageView[];
  relations: ProductRelationView[];
  priceRange: PriceRange | null;
}

export interface ProductListResult {
  items: ProductWithVariants[];
  total: number;
  page: number;
  pageSize: number;
}

const uuidSchema = z.uuid();

/** Non-UUID ids can never exist — treat as not found (404), never a 500. */
function isUuid(value: string): boolean {
  return uuidSchema.safeParse(value).success;
}

/**
 * Parse write-path input, translating a zod failure into a typed
 * CoreError("validation") so callers get the same error class the service
 * raises for its own semantic checks (the products test asserts `code`).
 */
function parseWriteInput<T>(
  schema: { parse: (raw: unknown) => T },
  raw: unknown,
  context: string,
): T {
  try {
    return schema.parse(raw);
  } catch (error) {
    if (error instanceof z.ZodError) {
      const detail = error.issues
        .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
        .join("; ");
      throw new CoreError("validation", `${context}: ${detail}`);
    }
    throw error;
  }
}

/**
 * SPEC §11.2: manual and CSV writes stamp the tenant default currency,
 * collected in the wizard's first step. Missing/garbage settings.currency is
 * a tenant-config error — never a silent fallback.
 */
async function getTenantCurrency(
  tx: TenantTx,
  tenantId: string,
): Promise<string> {
  const ops = drizzleOperators(tx);
  const rows = await tx
    .select({ settings: tenants.settings })
    .from(tenants)
    .where(ops.eq(tenants.id, tenantId))
    .limit(1);
  const settings = rows[0]?.settings;
  if (rows.length === 0) {
    throw new CoreError("not_found", `tenant ${tenantId} does not exist`);
  }
  const raw =
    typeof settings === "object" && settings !== null && !Array.isArray(settings)
      ? (settings as Record<string, unknown>)["currency"]
      : undefined;
  const currency = typeof raw === "string" ? raw.trim().toUpperCase() : "";
  if (!/^[A-Z]{3}$/.test(currency)) {
    throw new CoreError(
      "config",
      'tenant has no default currency configured — set settings.currency (ISO 4217, e.g. "USD") before writing products',
    );
  }
  return currency;
}

function resolveStock(variant: VariantInput): {
  stockStatus: "in_stock" | "out_of_stock" | "unknown";
  stockQty: number | null;
} {
  const stockQty = variant.stockQty ?? null;
  const stockStatus =
    variant.stockStatus ??
    (stockQty === null
      ? "unknown"
      : stockQty > 0
        ? "in_stock"
        : "out_of_stock");
  return { stockStatus, stockQty };
}

interface VariantWriteRecord {
  sku: string | null;
  optionValues: Record<string, string>;
  price: string;
  compareAtPrice: string | null;
  salePrice: string | null;
  saleStartsAt: Date | null;
  saleEndsAt: Date | null;
  barcode: string | null;
  weightG: number | null;
  lengthMm: number | null;
  widthMm: number | null;
  heightMm: number | null;
  backorderPolicy: string | null;
  currency: string;
  stockStatus: string;
  stockQty: number | null;
  imageUrl: string | null;
  externalId: string | null;
  active: boolean;
}

/**
 * Normalize + validate one variant input into a writable record.
 * `seenSignatures`/`seenExternalIds` accumulate across the variant set to
 * reject ambiguous duplicates before they hit the database.
 */
function buildVariantRecord(
  productType: "simple" | "variable" | "external",
  variant: VariantInput,
  index: number,
  currency: string,
  seenSignatures: Set<string>,
  seenExternalIds: Set<string>,
): { record: VariantWriteRecord; signature: string } {
  const optionValues =
    productType !== "variable" ? {} : normalizeOptionValues(variant.optionValues);
  if (productType === "variable" && Object.keys(optionValues).length === 0) {
    throw new CoreError(
      "validation",
      `variants[${index}]: a variable product variant needs at least one non-empty option value`,
    );
  }
  const signature = canonicalOptionSignature(optionValues);
  if (productType === "variable") {
    if (seenSignatures.has(signature)) {
      throw new CoreError(
        "validation",
        `variants[${index}]: duplicate option combination ${signature}`,
      );
    }
    seenSignatures.add(signature);
  }
  const externalId = variant.externalId ?? null;
  if (externalId !== null) {
    if (seenExternalIds.has(externalId)) {
      throw new CoreError(
        "validation",
        `variants[${index}]: duplicate variant externalId ${JSON.stringify(externalId)}`,
      );
    }
    seenExternalIds.add(externalId);
  }
  const { stockStatus, stockQty } = resolveStock(variant);
  return {
    signature,
    record: {
      sku: variant.sku ?? null,
      optionValues,
      price: variant.price,
      compareAtPrice: variant.compareAtPrice ?? null,
      salePrice: variant.salePrice ?? null,
      saleStartsAt: variant.saleStartsAt ?? null,
      saleEndsAt: variant.saleEndsAt ?? null,
      barcode: variant.barcode ?? null,
      weightG: variant.weightG ?? null,
      lengthMm: variant.lengthMm ?? null,
      widthMm: variant.widthMm ?? null,
      heightMm: variant.heightMm ?? null,
      backorderPolicy: variant.backorderPolicy ?? null,
      currency,
      stockStatus,
      stockQty,
      imageUrl: variant.imageUrl ?? null,
      externalId,
      active: variant.active ?? true,
    },
  };
}

/** §1: the products service is the ONLY writer of BOTH columns, in one statement. */
function resolveStatusPatch(patch: {
  status?: "draft" | "active" | "archived" | undefined;
  active?: boolean | undefined;
}): { status: string; active: boolean } | null {
  if (patch.status !== undefined) {
    return { status: patch.status, active: patch.status === "active" };
  }
  if (patch.active !== undefined) {
    // Backcompat: active=true → active; active=false → archived (§1 (a)).
    return patch.active
      ? { status: "active", active: true }
      : { status: "archived", active: false };
  }
  return null;
}

/** Sync-only store-currency stamp; validated /^[A-Z]{3}$/, bypasses getTenantCurrency. */
function assertCurrencyOverride(value: string): string {
  if (!/^[A-Z]{3}$/.test(value)) {
    throw new CoreError(
      "validation",
      `currencyOverride must be an ISO-4217 uppercase code, got ${JSON.stringify(value)}`,
    );
  }
  return value;
}

/** True when the error (or a wrapped cause) is a Postgres 23505 unique violation. */
function isUniqueViolation(error: unknown): boolean {
  let cursor: unknown = error;
  for (let depth = 0; depth < 5 && cursor instanceof Error; depth++) {
    if ((cursor as { code?: unknown }).code === "23505") return true;
    cursor = cursor.cause;
  }
  return false;
}

/**
 * Resolve the effective currency for a write: sync-only override (validated)
 * or the tenant default. §11.2 — nothing silently becomes USD.
 */
async function resolveWriteCurrency(
  tx: TenantTx,
  tenantId: string,
  opts: ProductWriteOptions,
): Promise<string> {
  return opts.currencyOverride !== undefined
    ? assertCurrencyOverride(opts.currencyOverride)
    : getTenantCurrency(tx, tenantId);
}

/**
 * §8: in-tenant id resolution BEFORE any nested write. Postgres FK checks
 * BYPASS RLS, so a cross-tenant id would pass 23503 and silently write a
 * dangling link — the in-tx SELECT (RLS + belt predicate) is the only gate.
 */
async function assertIdsInTenant(
  tx: TenantTx,
  ops: Operators,
  tenantId: string,
  table: "categories" | "product_tag_defs" | "products",
  ids: readonly string[],
  field: string,
): Promise<void> {
  if (ids.length === 0) return;
  const { sql } = ops;
  const res = await tx.execute(
    sql`select id::text as id from ${sql.raw(table)} where tenant_id = ${tenantId} and id in ${ids}`,
  );
  const found = new Set((res.rows as Array<{ id: string }>).map((r) => r.id));
  for (const id of ids) {
    if (!found.has(id)) {
      throw new CoreError("not_found", `unknown ${field} ${id}`);
    }
  }
}

/**
 * §1/§8: clear-then-set the primary category flag (the partial unique
 * product_categories_one_primary forbids set-before-clear). Wrapped in a
 * SAVEPOINT so a concurrent writer's 23505 rolls back cleanly and retries ONCE.
 */
async function setPrimaryCategoryTx(
  tx: TenantTx,
  ops: Operators,
  tenantId: string,
  productId: string,
  primaryId: string,
): Promise<void> {
  const { sql } = ops;
  const run = (t: TenantTx): Promise<unknown> =>
    t.transaction(async (sp) => {
      await sp.execute(sql`
        update product_categories set is_primary = false
         where tenant_id = ${tenantId} and product_id = ${productId} and is_primary`);
      await sp.execute(sql`
        update product_categories set is_primary = true
         where tenant_id = ${tenantId} and product_id = ${productId}
           and category_id = ${primaryId}`);
    });
  try {
    await run(tx);
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    await run(tx);
  }
}

/**
 * §1: replace the product↔category link set. index 0 = primary. Refreshes the
 * products.category denorm to the primary's name (NULL when the set is empty).
 */
async function syncCategoryLinksTx(
  tx: TenantTx,
  ops: Operators,
  tenantId: string,
  productId: string,
  categoryIds: readonly string[],
): Promise<void> {
  const { sql } = ops;
  await assertIdsInTenant(tx, ops, tenantId, "categories", categoryIds, "categoryId");
  if (categoryIds.length === 0) {
    await tx.execute(sql`
      delete from product_categories
       where tenant_id = ${tenantId} and product_id = ${productId}`);
  } else {
    await tx.execute(sql`
      delete from product_categories
       where tenant_id = ${tenantId} and product_id = ${productId}
         and category_id not in ${categoryIds}`);
    for (const categoryId of categoryIds) {
      await tx.execute(sql`
        insert into product_categories (tenant_id, product_id, category_id, is_primary)
        values (${tenantId}, ${productId}, ${categoryId}, false)
        on conflict (product_id, category_id) do nothing`);
    }
    await setPrimaryCategoryTx(tx, ops, tenantId, productId, categoryIds[0]!);
  }
  await tx.execute(sql`
    update products p set
      category = (
        select c.name from product_categories pc
          join categories c on c.id = pc.category_id and c.tenant_id = ${tenantId}
         where pc.tenant_id = ${tenantId} and pc.product_id = ${productId} and pc.is_primary
         limit 1),
      updated_at = now()
    where p.id = ${productId} and p.tenant_id = ${tenantId}`);
}

/** §1: replace the product's tag links (naive delete-then-insert). */
async function syncTagLinksTx(
  tx: TenantTx,
  ops: Operators,
  tenantId: string,
  productId: string,
  tagIds: readonly string[],
): Promise<void> {
  const { sql } = ops;
  await assertIdsInTenant(tx, ops, tenantId, "product_tag_defs", tagIds, "tagId");
  await tx.execute(sql`
    delete from product_tag_links
     where tenant_id = ${tenantId} and product_id = ${productId}`);
  for (const tagId of tagIds) {
    await tx.execute(sql`
      insert into product_tag_links (tenant_id, product_id, tag_id)
      values (${tenantId}, ${productId}, ${tagId})`);
  }
}

/**
 * §1: replace the product's image gallery — position = array index. Then
 * refresh denorms: products.image_url = first variant-less url; each referenced
 * variant's image_url = its lowest-position image url.
 */
async function syncImagesTx(
  tx: TenantTx,
  ops: Operators,
  tenantId: string,
  productId: string,
  images: ReadonlyArray<{
    url: string;
    alt?: string | null | undefined;
    variantId?: string | null | undefined;
  }>,
): Promise<void> {
  const { sql } = ops;
  const variantIds = images
    .map((img) => img.variantId ?? null)
    .filter((v): v is string => v !== null);
  if (variantIds.length > 0) {
    // Each non-null variantId must exist AND belong to this product.
    const res = await tx.execute(sql`
      select id::text as id from product_variants
       where tenant_id = ${tenantId} and product_id = ${productId}
         and id in ${variantIds}`);
    const found = new Set((res.rows as Array<{ id: string }>).map((r) => r.id));
    for (const vid of variantIds) {
      if (!found.has(vid)) {
        throw new CoreError("not_found", `unknown image variantId ${vid}`);
      }
    }
  }
  await tx.execute(sql`
    delete from product_images
     where tenant_id = ${tenantId} and product_id = ${productId}`);
  for (const [index, img] of images.entries()) {
    await tx.execute(sql`
      insert into product_images (tenant_id, product_id, variant_id, url, alt, position)
      values (${tenantId}, ${productId}, ${img.variantId ?? null}, ${img.url},
              ${img.alt ?? null}, ${index})`);
  }
  await tx.execute(sql`
    update products p set image_url = (
      select url from product_images
       where tenant_id = ${tenantId} and product_id = ${productId} and variant_id is null
       order by position asc limit 1)
    where p.id = ${productId} and p.tenant_id = ${tenantId}`);
  for (const variantId of new Set(variantIds)) {
    await tx.execute(sql`
      update product_variants v set image_url = (
        select url from product_images
         where tenant_id = ${tenantId} and product_id = ${productId} and variant_id = ${variantId}
         order by position asc limit 1)
      where v.id = ${variantId} and v.tenant_id = ${tenantId}`);
  }
}

/**
 * §1/§3: replace the product's MANUAL relations (synced rows untouched). Dedupe
 * on (relatedProductId, relation); self-references are a validation error.
 */
async function syncRelationsTx(
  tx: TenantTx,
  ops: Operators,
  tenantId: string,
  productId: string,
  relations: ReadonlyArray<{
    relatedProductId: string;
    relation: RelationType;
    position?: number | undefined;
    qty?: number | null | undefined;
  }>,
): Promise<void> {
  const { sql } = ops;
  const relatedIds = relations.map((r) => r.relatedProductId);
  await assertIdsInTenant(tx, ops, tenantId, "products", relatedIds, "relatedProductId");
  const deduped = new Map<string, (typeof relations)[number]>();
  for (const rel of relations) {
    if (rel.relatedProductId === productId) {
      throw new CoreError("validation", "a product cannot relate to itself");
    }
    deduped.set(`${rel.relatedProductId}:${rel.relation}`, rel);
  }
  await tx.execute(sql`
    delete from product_relations
     where tenant_id = ${tenantId} and product_id = ${productId} and source = 'manual'`);
  let position = 0;
  for (const rel of deduped.values()) {
    await tx.execute(sql`
      insert into product_relations
        (tenant_id, product_id, related_product_id, relation, position, qty, source)
      values (${tenantId}, ${productId}, ${rel.relatedProductId}, ${rel.relation},
              ${rel.position ?? position}, ${rel.qty ?? null}, 'manual')`);
    position++;
  }
}

/**
 * §1: replace a variant's qty tiers — currency STAMPED from the variant (there
 * is no tier currency input). Absent `tiers` leaves them untouched; [] clears.
 */
async function syncTiersTx(
  tx: TenantTx,
  ops: Operators,
  tenantId: string,
  variantId: string,
  variantCurrency: string,
  tiers: ReadonlyArray<{ minQty: number; unitPrice: string }>,
): Promise<void> {
  const { sql } = ops;
  await tx.execute(sql`
    delete from price_tiers
     where tenant_id = ${tenantId} and variant_id = ${variantId}`);
  for (const tier of tiers) {
    await tx.execute(sql`
      insert into price_tiers (tenant_id, variant_id, min_qty, unit_price, currency)
      values (${tenantId}, ${variantId}, ${tier.minQty}, ${tier.unitPrice}, ${variantCurrency})`);
  }
}

/**
 * §1: resolve a brand id to its name for the products.brand denorm. Returns
 * null when brandId is null (clears the denorm); unknown id → not_found.
 */
async function resolveBrandDenormTx(
  tx: TenantTx,
  ops: Operators,
  tenantId: string,
  brandId: string | null,
): Promise<string | null> {
  if (brandId === null) return null;
  const { sql } = ops;
  const res = await tx.execute(sql`
    select name from brands where tenant_id = ${tenantId} and id = ${brandId} limit 1`);
  const row = res.rows[0] as { name: string } | undefined;
  if (!row) throw new CoreError("not_found", `unknown brandId ${brandId}`);
  return row.name;
}

/**
 * SPEC §3 / v1.3 §2: price_min/price_max are LOWEST/HIGHEST-POSSIBLE bounds
 * (priceBounds) over ACTIVE variants — sale prices count IGNORING the window,
 * tiers count, base prices set the max. Recomputed on every variant/tier/sale
 * write. NULL when no active variant remains.
 */
async function recomputePriceRange(
  tx: TenantTx,
  ops: Operators,
  tenantId: string,
  productId: string,
): Promise<void> {
  const { sql } = ops;
  const vres = await tx.execute(sql`
    select id::text as id, price, sale_price, sale_starts_at, sale_ends_at, currency
      from product_variants
     where product_id = ${productId} and tenant_id = ${tenantId} and active`);
  const vrows = vres.rows as Array<{
    id: string;
    price: string;
    sale_price: string | null;
    sale_starts_at: Date | string | null;
    sale_ends_at: Date | string | null;
    currency: string;
  }>;
  const tiersByVariant = new Map<string, EffectiveTier[]>();
  const ids = vrows.map((r) => r.id);
  if (ids.length > 0) {
    const tres = await tx.execute(sql`
      select variant_id::text as variant_id, min_qty, unit_price, currency
        from price_tiers
       where tenant_id = ${tenantId} and variant_id in ${ids}`);
    for (const t of tres.rows as Array<{
      variant_id: string;
      min_qty: number;
      unit_price: string;
      currency: string;
    }>) {
      const list = tiersByVariant.get(t.variant_id) ?? [];
      list.push({ minQty: t.min_qty, unitPrice: t.unit_price, currency: t.currency });
      tiersByVariant.set(t.variant_id, list);
    }
  }
  const variants = vrows.map((r) => ({
    price: r.price,
    salePrice: r.sale_price,
    saleStartsAt: r.sale_starts_at === null ? null : new Date(r.sale_starts_at),
    saleEndsAt: r.sale_ends_at === null ? null : new Date(r.sale_ends_at),
    currency: r.currency,
    active: true,
  }));
  const tiersArr = vrows.map((r) => tiersByVariant.get(r.id) ?? []);
  const { priceMin, priceMax } = priceBounds(variants, tiersArr);
  await tx.execute(sql`
    update products set price_min = ${priceMin}, price_max = ${priceMax}
     where id = ${productId} and tenant_id = ${tenantId}`);
}

/** Batch-load qty tiers (stamped currency) for a set of variant ids. */
async function loadVariantTiers(
  tx: TenantTx,
  ops: Operators,
  tenantId: string,
  variantIds: readonly string[],
): Promise<Map<string, VariantTier[]>> {
  const map = new Map<string, VariantTier[]>();
  if (variantIds.length === 0) return map;
  const { sql } = ops;
  const res = await tx.execute(sql`
    select variant_id::text as variant_id, min_qty, unit_price, currency
      from price_tiers
     where tenant_id = ${tenantId} and variant_id in ${variantIds}
     order by min_qty asc`);
  for (const t of res.rows as Array<{
    variant_id: string;
    min_qty: number;
    unit_price: string;
    currency: string;
  }>) {
    const list = map.get(t.variant_id) ?? [];
    list.push({ minQty: t.min_qty, unitPrice: t.unit_price, currency: t.currency });
    map.set(t.variant_id, list);
  }
  return map;
}

/**
 * Enrich a stored variant with its tiers + the §2 effective-now price/sale flag.
 * A single `now` is passed per response for determinism; a null engine result
 * (unparseable money) serializes as effectivePrice: null, onSale: false + a log.
 */
function enrichVariant(
  tenantId: string,
  v: ProductVariantRecord,
  tiers: VariantTier[],
  now: Date,
): VariantWithExtras {
  const eff = effectiveUnitPrice(
    {
      price: v.price,
      salePrice: v.salePrice,
      saleStartsAt: v.saleStartsAt,
      saleEndsAt: v.saleEndsAt,
      currency: v.currency,
    },
    tiers,
    1,
    now,
  );
  if (eff === null) {
    console.warn(
      `[products] effectiveUnitPrice returned null for variant ${v.id} (tenant ${tenantId})`,
    );
    return { ...v, tiers, effectivePrice: null, onSale: false };
  }
  return { ...v, tiers, effectivePrice: eff.money, onSale: eff.onSale };
}

/**
 * Product-level effective-now price range = min/max of the ACTIVE variants'
 * `effectivePrice` (already computed by enrichVariant via the §2 engine).
 * Comparison is on integer cents (moneyToCents) — the returned bounds are
 * verbatim variant `effectivePrice` strings, so this is a pure selection, not
 * money arithmetic. Returns null when no active variant has a parseable price
 * (mirrors the Plan-B fallback exactly, so backend and UI never disagree).
 */
function computePriceRange(variants: readonly VariantWithExtras[]): PriceRange | null {
  let min: string | null = null;
  let max: string | null = null;
  let minCents = 0;
  let maxCents = 0;
  for (const v of variants) {
    if (!v.active || v.effectivePrice === null) continue;
    const cents = moneyToCents(v.effectivePrice);
    if (cents === null) continue;
    if (min === null || cents < minCents) {
      min = v.effectivePrice;
      minCents = cents;
    }
    if (max === null || cents > maxCents) {
      max = v.effectivePrice;
      maxCents = cents;
    }
  }
  if (min === null || max === null) return null;
  // Normalize through cents so "80" and "80.00" never read as different bounds.
  return { min: centsToMoney(minCents), max: centsToMoney(maxCents) };
}

/** Batch-load category links (primary first) keyed by product id. */
async function loadCategoryLinks(
  tx: TenantTx,
  ops: Operators,
  tenantId: string,
  productIds: readonly string[],
): Promise<Map<string, CategoryLink[]>> {
  const map = new Map<string, CategoryLink[]>();
  if (productIds.length === 0) return map;
  const { sql } = ops;
  const res = await tx.execute(sql`
    select pc.product_id::text as product_id, pc.category_id::text as category_id,
           c.name, c.slug, pc.is_primary
      from product_categories pc
      join categories c on c.id = pc.category_id and c.tenant_id = ${tenantId}
     where pc.tenant_id = ${tenantId} and pc.product_id in ${productIds}
     order by pc.is_primary desc, c.position asc, c.name asc`);
  for (const r of res.rows as Array<{
    product_id: string;
    category_id: string;
    name: string;
    slug: string;
    is_primary: boolean;
  }>) {
    const list = map.get(r.product_id) ?? [];
    list.push({
      categoryId: r.category_id,
      name: r.name,
      slug: r.slug,
      isPrimary: r.is_primary,
    });
    map.set(r.product_id, list);
  }
  return map;
}

/** Batch-load tag ids keyed by product id. */
async function loadTagIds(
  tx: TenantTx,
  ops: Operators,
  tenantId: string,
  productIds: readonly string[],
): Promise<Map<string, string[]>> {
  const map = new Map<string, string[]>();
  if (productIds.length === 0) return map;
  const { sql } = ops;
  const res = await tx.execute(sql`
    select product_id::text as product_id, tag_id::text as tag_id
      from product_tag_links
     where tenant_id = ${tenantId} and product_id in ${productIds}
     order by tag_id asc`);
  for (const r of res.rows as Array<{ product_id: string; tag_id: string }>) {
    const list = map.get(r.product_id) ?? [];
    list.push(r.tag_id);
    map.set(r.product_id, list);
  }
  return map;
}

/**
 * Detail read: product + variants (enriched) + categoryLinks + tagIds + images
 * + relations. `images`/`relations` are DETAIL-ONLY — listProducts omits them.
 */
async function fetchProductWithVariants(
  tx: TenantTx,
  ops: Operators,
  tenantId: string,
  productId: string,
): Promise<ProductWithVariants | null> {
  const { and, eq, sql } = ops;
  const productRows = await tx
    .select()
    .from(products)
    .where(and(eq(products.id, productId), eq(products.tenantId, tenantId)))
    .limit(1);
  const product = productRows[0];
  if (!product) return null;
  const variantRows = await tx
    .select()
    .from(productVariants)
    .where(
      and(
        eq(productVariants.productId, productId),
        eq(productVariants.tenantId, tenantId),
      ),
    )
    .orderBy(sql`${productVariants.updatedAt} asc, ${productVariants.id} asc`);

  const now = new Date();
  const tiersByVariant = await loadVariantTiers(
    tx,
    ops,
    tenantId,
    variantRows.map((v) => v.id),
  );
  const variants = variantRows.map((v) =>
    enrichVariant(tenantId, v, tiersByVariant.get(v.id) ?? [], now),
  );
  const categoryLinks =
    (await loadCategoryLinks(tx, ops, tenantId, [productId])).get(productId) ?? [];
  const tagIds = (await loadTagIds(tx, ops, tenantId, [productId])).get(productId) ?? [];

  const imgRes = await tx.execute(sql`
    select id::text as id, url, alt, variant_id::text as variant_id, position
      from product_images
     where tenant_id = ${tenantId} and product_id = ${productId}
     order by position asc, id asc`);
  const images: ProductImageView[] = (
    imgRes.rows as Array<{
      id: string;
      url: string;
      alt: string | null;
      variant_id: string | null;
      position: number;
    }>
  ).map((r) => ({
    id: r.id,
    url: r.url,
    alt: r.alt,
    variantId: r.variant_id,
    position: r.position,
  }));

  const relRes = await tx.execute(sql`
    select pr.related_product_id::text as related_product_id,
           p.name as related_product_name, pr.relation, pr.position, pr.qty, pr.source
      from product_relations pr
      left join products p
        on p.id = pr.related_product_id and p.tenant_id = ${tenantId}
     where pr.tenant_id = ${tenantId} and pr.product_id = ${productId}
     order by pr.relation asc, pr.position asc`);
  const relations: ProductRelationView[] = (
    relRes.rows as Array<{
      related_product_id: string;
      related_product_name: string | null;
      relation: string;
      position: number;
      qty: number | null;
      source: string;
    }>
  ).map((r) => ({
    relatedProductId: r.related_product_id,
    relatedProductName: r.related_product_name ?? "",
    relation: r.relation as RelationType,
    position: r.position,
    qty: r.qty,
    source: r.source,
  }));

  return {
    ...product,
    variants,
    categoryLinks,
    tagIds,
    images,
    relations,
    priceRange: computePriceRange(variants),
  };
}

/**
 * Options common to the product write paths.
 */
export interface ProductWriteOptions {
  /**
   * Recompute + persist the TENANT_TOOL_DESC cache (tenants.settings.tool_desc,
   * SPEC §4) after this write. Default true for single admin/API writes. BULK
   * callers (catalog sync, CSV import) pass false and call refreshTenantToolDesc
   * ONCE at the end of the batch, so an n-product run does one facet scan, not n.
   */
  refreshToolDesc?: boolean;
  /**
   * SYNC-ONLY store-currency stamp (validated /^[A-Z]{3}$/) — bypasses
   * getTenantCurrency so an adapter can stamp the store's currency directly.
   */
  currencyOverride?: string;
}

/**
 * Create a product with its variants in one transaction. Input is validated
 * against createProductInputSchema (pass raw/unknown data safely).
 *
 * After the transaction commits, the SPEC §7.1 product pointer chunk is
 * synced (direct best-effort call — see ingest/pointer.ts for the choice) and,
 * unless the caller opts out, the §4 TENANT_TOOL_DESC cache is refreshed.
 */
export async function createProduct(
  tenantId: string,
  rawInput: unknown,
  opts: ProductWriteOptions = {},
): Promise<ProductWithVariants> {
  const input = parseWriteInput(createProductInputSchema, rawInput, "createProduct");
  const created = await withTenant(tenantId, async (tx) => {
    const ops = drizzleOperators(tx);
    const currency = await resolveWriteCurrency(tx, tenantId, opts);
    const seenSignatures = new Set<string>();
    const seenExternalIds = new Set<string>();
    const built = input.variants.map((variant, index) =>
      buildVariantRecord(
        input.productType,
        variant,
        index,
        currency,
        seenSignatures,
        seenExternalIds,
      ),
    );

    // §1: the products service is the ONLY writer of BOTH status and active.
    const statusPatch = resolveStatusPatch({
      status: input.status,
      active: input.active,
    }) ?? { status: "active", active: true };

    // brandId (when given) drives the products.brand denorm; unknown id → 404.
    let brandDenorm = input.brand ?? null;
    let brandIdValue: string | null = null;
    if (input.brandId !== undefined) {
      brandIdValue = input.brandId;
      brandDenorm = await resolveBrandDenormTx(tx, ops, tenantId, input.brandId);
    }

    let inserted: ProductRecord[];
    try {
      inserted = await tx
        .insert(products)
        .values({
          tenantId,
          name: input.name,
          description: input.description ?? null,
          brand: brandDenorm,
          brandId: brandIdValue,
          category: input.category ?? null,
          productType: input.productType,
          status: statusPatch.status,
          active: statusPatch.active,
          options: normalizeOptions(input.options),
          attributes: normalizeAttributes(input.attributes ?? {}),
          imageUrl: input.imageUrl ?? null,
          url: input.url ?? null,
          minOrderQty: input.minOrderQty,
          maxOrderQty: input.maxOrderQty,
          qtyStep: input.qtyStep,
          soldIndividually: input.soldIndividually,
          requiresShipping: input.requiresShipping,
          virtual: input.virtual,
          externalUrl: input.externalUrl,
          externalButtonText: input.externalButtonText,
          slug: input.slug,
          metaTitle: input.metaTitle,
          metaDescription: input.metaDescription,
          ratingAvg:
            typeof input.ratingAvg === "number"
              ? String(input.ratingAvg)
              : input.ratingAvg,
          ratingCount: input.ratingCount,
          source: input.source,
          externalId: input.externalId ?? null,
          currency,
        })
        .returning();
    } catch (error) {
      translateDbError(error, "createProduct");
    }
    const product = inserted[0];
    if (!product) {
      throw new CoreError("validation", "createProduct: insert returned no row");
    }

    let insertedVariants: ProductVariantRecord[];
    try {
      insertedVariants = await tx
        .insert(productVariants)
        .values(
          built.map(({ record }) => ({
            ...record,
            productId: product.id,
            tenantId,
          })),
        )
        .returning();
    } catch (error) {
      translateDbError(error, "createProduct variants");
    }

    // Map inserted rows back to inputs (by option signature) to write tiers.
    const bySignature = new Map(
      insertedVariants.map((v) => [
        canonicalOptionSignature(toStringRecord(v.optionValues)),
        v,
      ]),
    );
    for (const [index, variant] of input.variants.entries()) {
      if (variant.tiers === undefined) continue;
      const row = bySignature.get(built[index]!.signature);
      if (row) {
        await syncTiersTx(tx, ops, tenantId, row.id, row.currency, variant.tiers);
      }
    }

    if (input.categoryIds !== undefined) {
      await syncCategoryLinksTx(tx, ops, tenantId, product.id, input.categoryIds);
    }
    if (input.tagIds !== undefined) {
      await syncTagLinksTx(tx, ops, tenantId, product.id, input.tagIds);
    }
    if (input.images !== undefined) {
      await syncImagesTx(tx, ops, tenantId, product.id, input.images);
    }
    if (input.relations !== undefined) {
      await syncRelationsTx(tx, ops, tenantId, product.id, input.relations);
    }

    await recomputePriceRange(tx, ops, tenantId, product.id);
    const full = await fetchProductWithVariants(tx, ops, tenantId, product.id);
    if (!full) {
      throw new CoreError("not_found", "createProduct: row vanished mid-transaction");
    }
    return full;
  });
  // Post-commit on purpose: pointer sync opens its own withTenant transactions
  // (a different connection would not see the uncommitted product) and calls
  // the embedding API, which must never run under an open transaction.
  await syncProductPointerBestEffort(tenantId, [created.id]);
  // §4 sync-time cache: a new product may add attribute/option/category facets.
  if (opts.refreshToolDesc !== false) await refreshTenantToolDescBestEffort(tenantId);
  // §5: refresh machine translations for this entity (best-effort, no-op when off).
  await enqueueTranslateBestEffort(tenantId, "product", created.id);
  return created;
}

/**
 * Replace a product's variant set (authoritative). Inputs are matched to
 * existing rows by id, then external_id, then normalized option signature —
 * so re-imports and admin edits update rows in place instead of churning ids.
 * Unmatched existing rows are deleted; the schema guarantees the replacement
 * set is non-empty, preserving the ≥1-variant invariant.
 */
async function replaceVariants(
  tx: TenantTx,
  ops: Operators,
  product: ProductRecord,
  inputs: readonly VariantInput[],
  currency: string,
): Promise<void> {
  const { and, eq, inArray } = ops;
  const productType = product.productType === "variable" ? "variable" : "simple";
  if (productType === "simple" && inputs.length !== 1) {
    throw new CoreError(
      "validation",
      "a simple product has exactly one default variant",
    );
  }

  const existing = await tx
    .select()
    .from(productVariants)
    .where(
      and(
        eq(productVariants.productId, product.id),
        eq(productVariants.tenantId, product.tenantId),
      ),
    );
  const byId = new Map(existing.map((v) => [v.id, v]));
  const byExternalId = new Map(
    existing
      .filter((v) => v.externalId !== null)
      .map((v) => [v.externalId as string, v]),
  );
  const bySignature = new Map(
    existing.map((v) => [
      canonicalOptionSignature(toStringRecord(v.optionValues)),
      v,
    ]),
  );

  const seenSignatures = new Set<string>();
  const seenExternalIds = new Set<string>();
  const claimed = new Set<string>();
  const updates: { id: string; record: VariantWriteRecord }[] = [];
  const inserts: VariantWriteRecord[] = [];
  /** Tier writes, resolved to a variant id after inserts return. */
  const tierPlan: Array<{
    signature: string;
    externalId: string | null;
    tiers: ReadonlyArray<{ minQty: number; unitPrice: string }>;
    currency: string;
    targetId?: string;
  }> = [];

  for (const [index, input] of inputs.entries()) {
    if (productType === "simple") {
      const normalized = normalizeOptionValues(input.optionValues);
      if (Object.keys(normalized).length > 0) {
        throw new CoreError(
          "validation",
          "a simple product's default variant cannot carry option values",
        );
      }
    }
    const { record, signature } = buildVariantRecord(
      productType,
      input,
      index,
      currency,
      seenSignatures,
      seenExternalIds,
    );

    let target: ProductVariantRecord | undefined;
    if (input.id !== undefined) {
      target = byId.get(input.id);
      if (!target) {
        throw new CoreError(
          "validation",
          `variants[${index}]: variant ${input.id} does not belong to this product`,
        );
      }
    } else if (record.externalId !== null && byExternalId.has(record.externalId)) {
      target = byExternalId.get(record.externalId);
    } else {
      target = bySignature.get(signature);
    }

    if (target !== undefined) {
      if (claimed.has(target.id)) {
        throw new CoreError(
          "validation",
          `variants[${index}]: multiple inputs resolve to the same existing variant`,
        );
      }
      claimed.add(target.id);
      updates.push({ id: target.id, record });
      if (input.tiers !== undefined) {
        tierPlan.push({
          signature,
          externalId: record.externalId,
          tiers: input.tiers,
          currency: record.currency,
          targetId: target.id,
        });
      }
    } else {
      inserts.push(record);
      if (input.tiers !== undefined) {
        tierPlan.push({
          signature,
          externalId: record.externalId,
          tiers: input.tiers,
          currency: record.currency,
        });
      }
    }
  }

  try {
    for (const update of updates) {
      await tx
        .update(productVariants)
        .set({ ...update.record, updatedAt: new Date() })
        .where(
          and(
            eq(productVariants.id, update.id),
            eq(productVariants.tenantId, product.tenantId),
          ),
        );
    }
    if (inserts.length > 0) {
      const insertedRows = await tx
        .insert(productVariants)
        .values(
          inserts.map((record) => ({
            ...record,
            productId: product.id,
            tenantId: product.tenantId,
          })),
        )
        .returning();
      // Resolve tier writes for the just-inserted rows (external_id, else signature).
      const insertedByExternal = new Map(
        insertedRows
          .filter((v) => v.externalId !== null)
          .map((v) => [v.externalId as string, v]),
      );
      const insertedBySignature = new Map(
        insertedRows.map((v) => [
          canonicalOptionSignature(toStringRecord(v.optionValues)),
          v,
        ]),
      );
      for (const plan of tierPlan) {
        if (plan.targetId !== undefined) continue;
        const row =
          plan.externalId !== null
            ? insertedByExternal.get(plan.externalId)
            : insertedBySignature.get(plan.signature);
        if (row) plan.targetId = row.id;
      }
    }
    const toDelete = existing
      .filter((v) => !claimed.has(v.id))
      .map((v) => v.id);
    if (toDelete.length > 0) {
      await tx
        .delete(productVariants)
        .where(
          and(
            inArray(productVariants.id, toDelete),
            eq(productVariants.tenantId, product.tenantId),
          ),
        );
    }
    // §1: tiers stamped with the variant's currency — the service owns it.
    for (const plan of tierPlan) {
      if (plan.targetId === undefined) continue;
      await syncTiersTx(tx, ops, product.tenantId, plan.targetId, plan.currency, plan.tiers);
    }
  } catch (error) {
    translateDbError(error, "replaceVariants");
  }
}

/**
 * Patch a product (and optionally replace its variant set). Returns null when
 * the product does not exist FOR THIS TENANT — RLS makes foreign rows
 * indistinguishable from missing ones, so routes answer 404 either way.
 * Currency is restamped (product + variants) only when variants are written,
 * keeping a product and its variants consistent with each other.
 */
export async function updateProduct(
  tenantId: string,
  productId: string,
  rawPatch: unknown,
  opts: ProductWriteOptions = {},
): Promise<ProductWithVariants | null> {
  if (!isUuid(productId)) return null;
  const patch = parseWriteInput(updateProductInputSchema, rawPatch, "updateProduct");
  const updated = await withTenant(tenantId, async (tx) => {
    const ops = drizzleOperators(tx);
    const { and, eq } = ops;
    const existingRows = await tx
      .select()
      .from(products)
      .where(and(eq(products.id, productId), eq(products.tenantId, tenantId)))
      .limit(1);
    const existing = existingRows[0];
    if (!existing) return null;

    const has = (key: string): boolean => Object.hasOwn(patch, key);
    const set: Record<string, unknown> = { updatedAt: new Date() };
    if (patch.name !== undefined) set["name"] = patch.name;
    if (has("description")) set["description"] = patch.description ?? null;
    if (has("brand")) set["brand"] = patch.brand ?? null;
    if (has("category")) set["category"] = patch.category ?? null;
    if (has("imageUrl")) set["imageUrl"] = patch.imageUrl ?? null;
    if (has("url")) set["url"] = patch.url ?? null;
    if (has("externalId")) set["externalId"] = patch.externalId ?? null;
    if (patch.attributes !== undefined) {
      set["attributes"] = normalizeAttributes(patch.attributes);
    }
    if (patch.options !== undefined) {
      set["options"] = normalizeOptions(patch.options);
    }
    // §1: status/active dual-write — folded into the single UPDATE.
    const statusPatch = resolveStatusPatch({
      status: patch.status,
      active: patch.active,
    });
    if (statusPatch !== null) {
      set["status"] = statusPatch.status;
      set["active"] = statusPatch.active;
    }
    // brandId (when present) drives the products.brand denorm; unknown id → 404.
    if (has("brandId")) {
      const bid = patch.brandId ?? null;
      set["brandId"] = bid;
      set["brand"] = await resolveBrandDenormTx(tx, ops, tenantId, bid);
    }
    if (has("minOrderQty")) set["minOrderQty"] = patch.minOrderQty ?? null;
    if (has("maxOrderQty")) set["maxOrderQty"] = patch.maxOrderQty ?? null;
    if (has("qtyStep")) set["qtyStep"] = patch.qtyStep ?? null;
    if (patch.soldIndividually !== undefined) set["soldIndividually"] = patch.soldIndividually;
    if (patch.requiresShipping !== undefined) set["requiresShipping"] = patch.requiresShipping;
    if (patch.virtual !== undefined) set["virtual"] = patch.virtual;
    if (has("externalUrl")) set["externalUrl"] = patch.externalUrl ?? null;
    if (has("externalButtonText")) set["externalButtonText"] = patch.externalButtonText ?? null;
    if (has("slug")) set["slug"] = patch.slug ?? null;
    if (has("metaTitle")) set["metaTitle"] = patch.metaTitle ?? null;
    if (has("metaDescription")) set["metaDescription"] = patch.metaDescription ?? null;
    if (has("ratingAvg")) {
      set["ratingAvg"] =
        typeof patch.ratingAvg === "number" ? String(patch.ratingAvg) : null;
    }
    if (has("ratingCount")) set["ratingCount"] = patch.ratingCount ?? null;

    if (patch.variants !== undefined) {
      const currency = await resolveWriteCurrency(tx, tenantId, opts);
      set["currency"] = currency;
      await replaceVariants(tx, ops, existing, patch.variants, currency);
    }

    try {
      await tx
        .update(products)
        .set(set)
        .where(and(eq(products.id, productId), eq(products.tenantId, tenantId)));
    } catch (error) {
      translateDbError(error, "updateProduct");
    }

    // Nested writers — each resolves ids in-tenant first (§8), each maintains
    // its denorm. Images run AFTER any variant replacement so variantId refs
    // resolve against the new variant set.
    if (patch.categoryIds !== undefined) {
      await syncCategoryLinksTx(tx, ops, tenantId, productId, patch.categoryIds);
    }
    if (patch.tagIds !== undefined) {
      await syncTagLinksTx(tx, ops, tenantId, productId, patch.tagIds);
    }
    if (patch.images !== undefined) {
      await syncImagesTx(tx, ops, tenantId, productId, patch.images);
    }
    if (patch.relations !== undefined) {
      await syncRelationsTx(tx, ops, tenantId, productId, patch.relations);
    }

    await recomputePriceRange(tx, ops, tenantId, productId);
    return fetchProductWithVariants(tx, ops, tenantId, productId);
  });
  // SPEC §7.1: pointer chunk regenerated on name/description/category/url
  // change (the content-hash skip makes irrelevant patches free) and dropped
  // when active flips off. Post-commit + best-effort — see createProduct.
  if (updated !== null) {
    await syncProductPointerBestEffort(tenantId, [productId]);
    // §4 sync-time cache: an edit may add/remove attribute/option/category facets
    // or flip active — any of which can change the TENANT_TOOL_DESC line.
    if (opts.refreshToolDesc !== false) await refreshTenantToolDescBestEffort(tenantId);
    // §5: name/description may have changed — refresh machine translations.
    await enqueueTranslateBestEffort(tenantId, "product", productId);
  }
  return updated;
}

/**
 * v1.3 §1 ARCHIVE path: status='archived' + active=false in one UPDATE.
 * Products are NEVER hard-deleted through the API (§6) — history, analytics,
 * and re-imports depend on the row surviving. Variants (and nested links) are
 * left untouched so reactivation restores the exact state.
 */
export async function deactivateProduct(
  tenantId: string,
  productId: string,
  opts: ProductWriteOptions = {},
): Promise<ProductWithVariants | null> {
  if (!isUuid(productId)) return null;
  const deactivated = await withTenant(tenantId, async (tx) => {
    const ops = drizzleOperators(tx);
    const { and, eq } = ops;
    // §1: ARCHIVE path — status/active dual-write in one UPDATE.
    const updated = await tx
      .update(products)
      .set({ status: "archived", active: false, updatedAt: new Date() })
      .where(and(eq(products.id, productId), eq(products.tenantId, tenantId)))
      .returning({ id: products.id });
    if (updated.length === 0) return null;
    return fetchProductWithVariants(tx, ops, tenantId, productId);
  });
  // SPEC §7.1: "deleted when it deactivates — otherwise dead products keep
  // surfacing forever". Post-commit + best-effort — see createProduct.
  if (deactivated !== null) {
    await syncProductPointerBestEffort(tenantId, [productId]);
    // §4 sync-time cache: dropping a product can remove its facets from the line.
    if (opts.refreshToolDesc !== false) await refreshTenantToolDescBestEffort(tenantId);
  }
  return deactivated;
}

export async function getProduct(
  tenantId: string,
  productId: string,
): Promise<ProductWithVariants | null> {
  if (!isUuid(productId)) return null;
  return withTenant(tenantId, async (tx) => {
    const ops = drizzleOperators(tx);
    return fetchProductWithVariants(tx, ops, tenantId, productId);
  });
}

/**
 * Admin product list: recall-first search (SPEC §4, landed week 2 — replaces
 * the week-1 ILIKE), active/stock filters, pagination. Variants are attached
 * so the UI derives displayed prices from them (price_min/max are
 * filter-only, never shown).
 *
 * Search shape (§4 verbatim):
 *  - WHERE: OR + prefix tsquery on the generated `search` tsvector
 *    (orPrefixTsquery; null → the sql`false` arm) OR
 *    word_similarity(p.name, query) > 0.3 — NEEDLE FIRST: the short product
 *    NAME is matched inside the long customer phrase (word_similarity(a,b)
 *    scans a's trigrams over extents of b). The 0.3 threshold is explicit in
 *    the WHERE (function form) — no reliance on the pg_trgm
 *    similarity_threshold/word_similarity_threshold GUCs, which only drive
 *    the % / <% operators we deliberately don't use. Also OR'd, since v1.4:
 *    a romanized `search_latin @@ chaty_search_tsquery(query)` arm and a
 *    romanized `word_similarity(chaty_romanize(name), chaty_romanize(query))
 *    > 0.3` arm, so a customer typing a Latin transliteration of a
 *    Georgian-script product name matches too.
 *  - ORDER: blended coalesce(ts_rank,0) + word_similarity DESC, not
 *    lexicographic — a strong fuzzy-only hit (misspelled exact name,
 *    ts_rank 0) must outrank five weak one-token prefix matches. Since v1.4
 *    the romanized search_latin ts_rank rides in the same blend (see the
 *    ORDER-construction comment below for the full formula).
 *  - inStockOnly=true mirrors §4's EXISTS variant guard with the stock
 *    filter. When the flag is absent the guard is NOT applied: this is the
 *    ADMIN list, and un-priceable products (zero active variants) must stay
 *    visible to be fixable. The customer-facing search_products tool (§4,
 *    week 3) applies the EXISTS guard unconditionally.
 */
export async function listProducts(
  tenantId: string,
  rawQuery: unknown = {},
): Promise<ProductListResult> {
  const query = listProductsQuerySchema.parse(rawQuery);
  // §1/§4: free-text category filter flows through the category TREE. Resolve
  // here (resolveCategoryFilter opens its OWN withTenant) so the same code path
  // serves the §6 admin route and the §4 agent tool — both call listProducts.
  const resolvedCategoryIds =
    query.category !== undefined ? await resolveCategoryFilter(tenantId, query.category) : [];
  return withTenant(tenantId, async (tx) => {
    const ops = drizzleOperators(tx);
    const { and, eq, inArray, sql } = ops;

    const clauses: SqlExpr[] = [eq(products.tenantId, tenantId)];
    if (query.active !== undefined) {
      clauses.push(eq(products.active, query.active));
    }
    if (query.status !== undefined) {
      clauses.push(eq(products.status, query.status));
    }
    const tsq = query.search === undefined ? null : orPrefixTsquery(query.search);
    if (query.search !== undefined) {
      // §5 search parity: match the source tsvector, the SOURCE-only trigram
      // fallback, OR any per-locale translated NAME tsvector (customers switch
      // languages mid-conversation, so ALL locales are searched).
      clauses.push(
        sql`(${
          tsq !== null ? sql`${products.search} @@ to_tsquery('simple', ${tsq})` : sql`false`
        }
          or word_similarity(${products.name}, ${query.search}) > 0.3
          or exists (select 1 from catalog_translations ct
                      where ct.tenant_id = ${tenantId}
                        and ct.entity_type = 'product' and ct.entity_id = ${products.id}
                        and ct.field = 'name'
                        and ${
                          tsq !== null
                            ? sql`ct.text_tsv @@ to_tsquery('simple', ${tsq})`
                            : sql`false`
                        })
          or ${products.searchLatin} @@ chaty_search_tsquery(${query.search})
          or word_similarity(chaty_romanize(${products.name}), chaty_romanize(${query.search})) > 0.3)`,
      );
    }
    // stock: in_stock (the inStockOnly alias maps here) vs out_of_stock.
    const wantInStock = query.stock === "in_stock" || query.inStockOnly === true;
    if (wantInStock) {
      clauses.push(sql`exists (
        select 1 from product_variants v
         where v.product_id = ${products.id}
           and v.tenant_id = ${tenantId}
           and v.active
           and v.stock_status = 'in_stock')`);
    }
    if (query.stock === "out_of_stock") {
      clauses.push(sql`not exists (
        select 1 from product_variants v
         where v.product_id = ${products.id}
           and v.tenant_id = ${tenantId}
           and v.active
           and v.stock_status = 'in_stock')`);
    }
    // §4: category / attribute / price filters belong in SQL so LIMIT is taken
    // over the FILTERED set — filtering the top-N-by-relevance in JS drops
    // matches ranked past the fetch window.
    if (query.category !== undefined) {
      // EXISTS-on-links across the resolved subtree, else the legacy ilike belt.
      if (resolvedCategoryIds.length > 0) {
        clauses.push(sql`exists (
          select 1 from product_categories pc
           where pc.product_id = ${products.id}
             and pc.tenant_id = ${tenantId}
             and pc.category_id in ${resolvedCategoryIds})`);
      } else {
        clauses.push(sql`${products.category} ilike ${query.category}`);
      }
    }
    if (query.categoryIds !== undefined && query.categoryIds.length > 0) {
      // callers pass DESCENDANT-EXPANDED ids from resolveCategoryFilter — ANY
      // link counts, primary NOT required.
      clauses.push(sql`exists (
        select 1 from product_categories pc
         where pc.product_id = ${products.id}
           and pc.tenant_id = ${tenantId}
           and pc.category_id in ${query.categoryIds})`);
    }
    if (query.brandId !== undefined) {
      clauses.push(eq(products.brandId, query.brandId));
    }
    if (query.tagId !== undefined) {
      clauses.push(sql`exists (
        select 1 from product_tag_links tl
         where tl.product_id = ${products.id}
           and tl.tenant_id = ${tenantId}
           and tl.tag_id = ${query.tagId})`);
    }
    if (query.source !== undefined) {
      clauses.push(eq(products.source, query.source));
    }
    if (query.filters !== undefined && Object.keys(query.filters).length > 0) {
      clauses.push(sql`${products.attributes} @> ${JSON.stringify(query.filters)}::jsonb`);
    }
    if (query.maxPrice !== undefined) {
      clauses.push(sql`${products.priceMin} is not null and ${products.priceMin} <= ${query.maxPrice}`);
    }
    const where = and(...clauses);

    // Blended relevance rank for search (ts_rank NULL-safe when tsq is null:
    // to_tsquery('simple', NULL) → NULL → coalesce 0, riding word_similarity
    // alone). When `search` is set the relevance order stays FIRST and
    // sort/dir are IGNORED. Otherwise `sort`/`dir` drive the order (dir
    // default: updated→desc, others→asc). Stable tiebreak either way.
    const dir = query.dir ?? (query.sort === "updated" ? "desc" : "asc");
    const dirSql = dir === "asc" ? sql`asc` : sql`desc`;
    let order: SqlExpr;
    if (query.search !== undefined) {
      // §5 rank blend: the GREATEST of the source-name ts_rank, the best
      // translated-name ts_rank, and (since v1.4) the romanized
      // search_latin ts_rank, plus BOTH trigram scores — the SOURCE-only
      // word_similarity(name, query) and the romanized
      // word_similarity(chaty_romanize(name), chaty_romanize(query)).
      order = sql`greatest(
                 coalesce(ts_rank(${products.search}, to_tsquery('simple', ${tsq})), 0),
                 coalesce((select max(ts_rank(ct.text_tsv, to_tsquery('simple', ${tsq})))
                             from catalog_translations ct
                            where ct.tenant_id = ${tenantId}
                              and ct.entity_type = 'product' and ct.entity_id = ${products.id}
                              and ct.field = 'name'), 0),
                 coalesce(ts_rank(${products.searchLatin}, chaty_search_tsquery(${query.search})), 0)
               ) + word_similarity(${products.name}, ${query.search})
                 + word_similarity(chaty_romanize(${products.name}), chaty_romanize(${query.search})) desc,
              ${products.updatedAt} desc, ${products.id} asc`;
    } else if (query.sort === "name") {
      order = sql`lower(${products.name}) ${dirSql}, ${products.id} asc`;
    } else if (query.sort === "price") {
      order = sql`${products.priceMin} ${dirSql} nulls last, ${products.id} asc`;
    } else {
      order = sql`${products.updatedAt} ${dirSql}, ${products.id} asc`;
    }

    const countRows = await tx
      .select({ total: sql<number>`count(*)::int` })
      .from(products)
      .where(where);
    const total = countRows[0]?.total ?? 0;

    const items = await tx
      .select()
      .from(products)
      .where(where)
      .orderBy(order)
      .limit(query.pageSize)
      .offset((query.page - 1) * query.pageSize);

    const ids = items.map((p) => p.id);
    const variantRows =
      ids.length === 0
        ? []
        : await tx
            .select()
            .from(productVariants)
            .where(
              and(
                inArray(productVariants.productId, ids),
                eq(productVariants.tenantId, tenantId),
              ),
            )
            .orderBy(
              sql`${productVariants.updatedAt} asc, ${productVariants.id} asc`,
            );
    // Batch categories/tiers/effective-price for the page; images and relations
    // stay OFF the LIST payload (except the existing imageUrl denorm).
    const now = new Date();
    const tiersByVariant = await loadVariantTiers(
      tx,
      ops,
      tenantId,
      variantRows.map((v) => v.id),
    );
    const categoryLinksByProduct = await loadCategoryLinks(tx, ops, tenantId, ids);
    const tagIdsByProduct = await loadTagIds(tx, ops, tenantId, ids);
    const variantsByProduct = new Map<string, VariantWithExtras[]>();
    for (const variant of variantRows) {
      const enriched = enrichVariant(
        tenantId,
        variant,
        tiersByVariant.get(variant.id) ?? [],
        now,
      );
      const list = variantsByProduct.get(variant.productId);
      if (list) list.push(enriched);
      else variantsByProduct.set(variant.productId, [enriched]);
    }

    return {
      items: items.map((product) => {
        const variants = variantsByProduct.get(product.id) ?? [];
        return {
          ...product,
          variants,
          categoryLinks: categoryLinksByProduct.get(product.id) ?? [],
          tagIds: tagIdsByProduct.get(product.id) ?? [],
          // LIST excludes image/relation CONTENT — always empty here.
          images: [],
          relations: [],
          priceRange: computePriceRange(variants),
        };
      }),
      total,
      page: query.page,
      pageSize: query.pageSize,
    };
  });
}

/**
 * §1/§2 nightly denorm re-verify belt (called by the worker's reconciliation
 * job as a best-effort trailing step). For every tenant, inside its own
 * withTenant, re-sync the denormalized columns the write paths maintain — a
 * cheap self-heal against any drift a crashed/partial write could have left:
 *   - products.category  = the PRIMARY category link's name;
 *   - products.brand     = brands.name for the product's brand_id;
 *   - products.image_url = the lowest-position variant-less product image;
 *   - variants.image_url = each variant's lowest-position image;
 * plus §2 hygiene: recompute price_min/max for products whose variant sale
 * window just closed (sale_ends_at in the last 24h) so a lapsed sale stops
 * skewing the range filter. Returns a per-tenant summary for logging.
 *
 * Cross-tenant tenant-id discovery is the §3 rollup-style ops exception (ids
 * only); all mutations run withTenant on the RLS-bound app role.
 */
export interface CatalogDenormReconcileResult {
  tenants: number;
}

export async function reconcileCatalogDenorms(): Promise<CatalogDenormReconcileResult> {
  const disco = await dangerouslyCrossTenantDb().execute<{ id: string }>(
    "select id::text as id from tenants order by id",
  );
  for (const t of disco.rows) {
    const tenantId = t.id;
    await withTenant(tenantId, async (tx) => {
      const { sql } = drizzleOperators(tx);
      // products.category = PRIMARY category name.
      await tx.execute(sql`
        update products p
           set category = c.name, updated_at = now()
          from product_categories pc
          join categories c on c.id = pc.category_id and c.tenant_id = ${tenantId}
         where pc.product_id = p.id and pc.is_primary
           and pc.tenant_id = ${tenantId} and p.tenant_id = ${tenantId}
           and p.category is distinct from c.name`);
      // products.brand = brands.name.
      await tx.execute(sql`
        update products p
           set brand = b.name, updated_at = now()
          from brands b
         where b.id = p.brand_id and b.tenant_id = ${tenantId} and p.tenant_id = ${tenantId}
           and p.brand is distinct from b.name`);
      // products.image_url = lowest-position variant-less product image.
      await tx.execute(sql`
        update products p
           set image_url = img.url, updated_at = now()
          from (
            select distinct on (product_id) product_id, url
              from product_images
             where tenant_id = ${tenantId} and variant_id is null
             order by product_id, position asc
          ) img
         where img.product_id = p.id and p.tenant_id = ${tenantId}
           and p.image_url is distinct from img.url`);
      // variants.image_url = each variant's lowest-position image.
      await tx.execute(sql`
        update product_variants v
           set image_url = img.url
          from (
            select distinct on (variant_id) variant_id, url
              from product_images
             where tenant_id = ${tenantId} and variant_id is not null
             order by variant_id, position asc
          ) img
         where img.variant_id = v.id and v.tenant_id = ${tenantId}
           and v.image_url is distinct from img.url`);
      // §2 hygiene: recompute price range for products whose sale just lapsed.
      const ops = drizzleOperators(tx);
      const lapsed = await tx.execute<{ id: string }>(sql`
        select distinct product_id::text as id
          from product_variants
         where tenant_id = ${tenantId}
           and sale_ends_at is not null
           and sale_ends_at >= now() - interval '24 hours'
           and sale_ends_at <= now()`);
      for (const row of lapsed.rows) {
        await recomputePriceRange(tx, ops, tenantId, row.id);
      }
    });
  }
  return { tenants: disco.rows.length };
}
