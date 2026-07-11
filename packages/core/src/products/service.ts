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
  products,
  productVariants,
  tenants,
  withTenant,
  type TenantTx,
} from "@chaty/db";
import { z } from "zod";
import { syncProductPointerBestEffort } from "../ingest/pointer";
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
import {
  createProductInputSchema,
  listProductsQuerySchema,
  updateProductInputSchema,
  type VariantInput,
} from "./schemas";

export type ProductRecord = typeof products.$inferSelect;
export type ProductVariantRecord = typeof productVariants.$inferSelect;

export interface ProductWithVariants extends ProductRecord {
  variants: ProductVariantRecord[];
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
  productType: "simple" | "variable",
  variant: VariantInput,
  index: number,
  currency: string,
  seenSignatures: Set<string>,
  seenExternalIds: Set<string>,
): { record: VariantWriteRecord; signature: string } {
  const optionValues =
    productType === "simple" ? {} : normalizeOptionValues(variant.optionValues);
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
      currency,
      stockStatus,
      stockQty,
      imageUrl: variant.imageUrl ?? null,
      externalId,
      active: variant.active ?? true,
    },
  };
}

/**
 * SPEC §3: price_min/price_max are denormalized from ACTIVE variants on every
 * variant write. NULL when no active variant remains (the §4 EXISTS guard
 * keeps such products away from customers; a periodic check flags them).
 */
async function recomputePriceRange(
  tx: TenantTx,
  ops: Operators,
  tenantId: string,
  productId: string,
): Promise<void> {
  const { sql } = ops;
  await tx.execute(sql`
    update ${products} set
      price_min = agg.min_price,
      price_max = agg.max_price
    from (
      select min(${productVariants.price}) as min_price,
             max(${productVariants.price}) as max_price
        from ${productVariants}
       where ${productVariants.productId} = ${productId}
         and ${productVariants.tenantId} = ${tenantId}
         and ${productVariants.active}
    ) as agg
    where ${products.id} = ${productId}
      and ${products.tenantId} = ${tenantId}
  `);
}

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
  const variants = await tx
    .select()
    .from(productVariants)
    .where(
      and(
        eq(productVariants.productId, productId),
        eq(productVariants.tenantId, tenantId),
      ),
    )
    .orderBy(sql`${productVariants.updatedAt} asc, ${productVariants.id} asc`);
  return { ...product, variants };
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
  const input = createProductInputSchema.parse(rawInput);
  const created = await withTenant(tenantId, async (tx) => {
    const ops = drizzleOperators(tx);
    const currency = await getTenantCurrency(tx, tenantId);
    const seenSignatures = new Set<string>();
    const seenExternalIds = new Set<string>();
    const variantRecords = input.variants.map(
      (variant, index) =>
        buildVariantRecord(
          input.productType,
          variant,
          index,
          currency,
          seenSignatures,
          seenExternalIds,
        ).record,
    );

    let inserted: ProductRecord[];
    try {
      inserted = await tx
        .insert(products)
        .values({
          tenantId,
          name: input.name,
          description: input.description ?? null,
          brand: input.brand ?? null,
          category: input.category ?? null,
          productType: input.productType,
          options: normalizeOptions(input.options),
          attributes: normalizeAttributes(input.attributes ?? {}),
          imageUrl: input.imageUrl ?? null,
          url: input.url ?? null,
          active: input.active,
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

    try {
      await tx.insert(productVariants).values(
        variantRecords.map((record) => ({
          ...record,
          productId: product.id,
          tenantId,
        })),
      );
    } catch (error) {
      translateDbError(error, "createProduct variants");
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
    } else {
      inserts.push(record);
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
      await tx.insert(productVariants).values(
        inserts.map((record) => ({
          ...record,
          productId: product.id,
          tenantId: product.tenantId,
        })),
      );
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
  const patch = updateProductInputSchema.parse(rawPatch);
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
    if (patch.active !== undefined) set["active"] = patch.active;

    if (patch.variants !== undefined) {
      const currency = await getTenantCurrency(tx, tenantId);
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
  }
  return updated;
}

/**
 * Soft-delete: active=false. Products are NEVER hard-deleted through the API
 * (§6) — history, analytics, and re-imports depend on the row surviving.
 * Variants are left untouched so reactivation restores the exact state.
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
    const updated = await tx
      .update(products)
      .set({ active: false, updatedAt: new Date() })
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
 *    the % / <% operators we deliberately don't use.
 *  - ORDER: blended coalesce(ts_rank,0) + word_similarity DESC, not
 *    lexicographic — a strong fuzzy-only hit (misspelled exact name,
 *    ts_rank 0) must outrank five weak one-token prefix matches.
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
  return withTenant(tenantId, async (tx) => {
    const ops = drizzleOperators(tx);
    const { and, eq, inArray, sql } = ops;

    const clauses: SqlExpr[] = [eq(products.tenantId, tenantId)];
    if (query.active !== undefined) {
      clauses.push(eq(products.active, query.active));
    }
    const tsq = query.search === undefined ? null : orPrefixTsquery(query.search);
    if (query.search !== undefined) {
      clauses.push(
        sql`(${
          tsq !== null
            ? sql`${products.search} @@ to_tsquery('simple', ${tsq})`
            : sql`false`
        } or word_similarity(${products.name}, ${query.search}) > 0.3)`,
      );
    }
    if (query.inStockOnly === true) {
      clauses.push(sql`exists (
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
      clauses.push(sql`${products.category} ilike ${query.category}`);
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
    // alone); recency order otherwise. Stable tiebreak either way.
    const order =
      query.search !== undefined
        ? sql`coalesce(ts_rank(${products.search}, to_tsquery('simple', ${tsq})), 0)
               + word_similarity(${products.name}, ${query.search}) desc,
              ${products.updatedAt} desc, ${products.id} asc`
        : sql`${products.updatedAt} desc, ${products.id} asc`;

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
    const variantsByProduct = new Map<string, ProductVariantRecord[]>();
    for (const variant of variantRows) {
      const list = variantsByProduct.get(variant.productId);
      if (list) list.push(variant);
      else variantsByProduct.set(variant.productId, [variant]);
    }

    return {
      items: items.map((product) => ({
        ...product,
        variants: variantsByProduct.get(product.id) ?? [],
      })),
      total,
      page: query.page,
      pageSize: query.pageSize,
    };
  });
}
