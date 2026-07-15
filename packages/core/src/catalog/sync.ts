/**
 * syncCatalog — SPEC §11.2 + v1.3 §3 catalog sync (mark-and-sweep, expanded).
 *
 * One full sync for one connection runs the §3 pipeline:
 *   1. fetchCategories?() → upsertCategoryTree — the per-tenant tree, under the
 *      claimCategoryTree advisory lock (parents before children, cycle/clamp/
 *      slug anomalies are per-run WARNINGS, never upsertErrors);
 *   2. fetchProducts() — a live store pull (injectable);
 *   3. flat-upsert every product-embedded category not covered by phase 1 (at
 *      root), so phase 4 resolution is a pure map lookup;
 *   4. per product: resolve category external-ids → local ids (path-ordered,
 *      [0] primary), brandRef → matchOrCreateBrandTx, tags → matchOrCreateTagsTx,
 *      images (variant images resolved after the variant write), then
 *      createProduct/updateProduct with the STORE currency override — every §3
 *      invariant holds. GROUPED PARENTS (empty variants + grouped_child
 *      relations) are HELD OUT here;
 *   5. relations SECOND PASS (incl. held grouped parents, whose display price is
 *      derived as the min of their resolved members' effective prices): resolve
 *      each relation to a local id and upsert it tagged with this run id, then
 *      mark-and-sweep platform relation rows BY RUN TAG (manual rows are never
 *      touched);
 *   6. MARK+SWEEP (PRODUCTS ONLY — categories/brands are NEVER swept, §3): stamp
 *      last_seen_at on every upserted product/variant and archive this
 *      connection's UNSTAMPED active rows through deactivateProduct, guarded by
 *      the WIPEOUT belt (an empty/truncated feed must never mass-archive).
 *
 * "Upsert alone never sees deletions": an upstream-deleted product simply stops
 * appearing, so the sweep is what retires it. HONEST LIMITATION (§1): a product
 * unpublished remotely and one deleted remotely both stop appearing in the feed
 * and both surface locally as `archived` — sync cannot distinguish them. A swept
 * product that REAPPEARS remotely transitions the SAME (tenant, source,
 * external_id) row back to active (no duplicate row).
 *
 * CURRENCY (§3): every synced row carries the STORE currency via the product
 * service's sync-only currencyOverride (closes the prior tenant-default gap);
 * catalog_connections.currency records the same store currency.
 */
import {
  products,
  productVariants,
  catalogConnections,
  claimCategoryTree,
  withTenant,
} from "@chaty/db";
import { sql } from "drizzle-orm";
import {
  createProduct,
  deactivateProduct,
  updateProduct,
  type ProductWithVariants,
} from "../products/service";
import { refreshTenantToolDescBestEffort } from "../products/tool-desc";
import { isCoreError } from "../products/errors";
import { drizzleOperators } from "../products/operators";
import { ensureUniqueSiblingSlugTx } from "../taxonomy/categories";
import { slugifyCatalogName } from "../taxonomy/slug";
import { matchOrCreateBrandTx } from "../taxonomy/brands";
import { matchOrCreateTagsTx } from "../taxonomy/tags";
import { effectiveUnitPrice, type EffectivePriceVariant, type EffectiveTier } from "../pricing/effective";
import { centsToMoney } from "../orders/money";
import { catalogAdapterRegistry, CatalogAdapterRegistry } from "./registry";
import { resolveCatalogConnection } from "./resolve";
import {
  normalizeStoreCurrency,
  toCreateProductInput,
  toUpdateProductInput,
} from "./normalize";
import type {
  CatalogFetchLike,
  CatalogSyncLogRecord,
  NormalizedCategoryNode,
  NormalizedProduct,
  SyncResult,
} from "./types";

/** Default wipeout-guard: skip the sweep if it would kill > half a catalog of ≥4 active rows. */
const DEFAULT_WIPEOUT_RATIO = 0.5;
const DEFAULT_WIPEOUT_MIN_PRIOR = 4;
/** §1 category tree depth cap (service-enforced; mirrors MAX_CATEGORY_DEPTH). */
const MAX_TREE_DEPTH = 6;

export interface SyncCatalogOptions {
  /** Adapter registry (default = the process-wide catalogAdapterRegistry). */
  registry?: CatalogAdapterRegistry;
  /** Injected HTTP handed to the adapter (default = adapter's own global fetch). */
  fetchImpl?: CatalogFetchLike;
  /** Clock for the mark timestamp + effective-price derivation (tests). */
  now?: () => Date;
  /** Structured sync logger (never logs secrets). */
  logger?: (record: CatalogSyncLogRecord) => void;
  /** Sweep-guard fraction of the prior active catalog (default 0.5). */
  wipeoutRatio?: number;
  /** Only guard once the prior catalog had at least this many active rows (default 4). */
  wipeoutMinPrior?: number;
}

const noopLog = (_r: CatalogSyncLogRecord): void => {};

const emptyResult = (status: SyncResult["status"], reason?: string): SyncResult => ({
  status,
  ...(reason ? { reason } : {}),
  fetched: 0,
  created: 0,
  updated: 0,
  deactivated: 0,
  relationsUpserted: 0,
  relationsSwept: 0,
  warnings: [],
});

// ---------------------------------------------------------------------------
// Existing per-connection bookkeeping helpers (unchanged skeleton).
// ---------------------------------------------------------------------------

/** Count active products for this connection's (tenant, source=platform). */
async function countActive(tenantId: string, platform: string): Promise<number> {
  return withTenant(tenantId, async (tx) => {
    const { and, eq } = drizzleOperators();
    const rows = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(products)
      .where(and(eq(products.tenantId, tenantId), eq(products.source, platform), sql`${products.status} <> 'archived'`));
    return rows[0]?.n ?? 0;
  });
}

/** Find an existing product id by the upsert key (tenant, source, external_id) + its type. */
async function findExisting(
  tenantId: string,
  platform: string,
  externalId: string,
): Promise<{ id: string; productType: string } | null> {
  return withTenant(tenantId, async (tx) => {
    const { and, eq } = drizzleOperators();
    const rows = await tx
      .select({ id: products.id, productType: products.productType })
      .from(products)
      .where(and(eq(products.tenantId, tenantId), eq(products.source, platform), eq(products.externalId, externalId)))
      .limit(1);
    return rows[0] ?? null;
  });
}

/** MARK: stamp last_seen_at on the product + all its variants. */
async function stampSeen(tenantId: string, productId: string, at: Date): Promise<void> {
  await withTenant(tenantId, async (tx) => {
    await tx.execute(sql`
      update ${products} set last_seen_at = ${at.toISOString()}::timestamptz
      where id = ${productId} and tenant_id = ${tenantId}`);
    await tx.execute(sql`
      update ${productVariants} set last_seen_at = ${at.toISOString()}::timestamptz
      where product_id = ${productId} and tenant_id = ${tenantId}`);
  });
}

/** SWEEP candidates: active products for this connection NOT stamped this run. */
async function findSweepCandidates(
  tenantId: string,
  platform: string,
  syncStartedAt: Date,
): Promise<string[]> {
  return withTenant(tenantId, async (tx) => {
    const rows = await tx.execute<{ id: string }>(sql`
      select id::text as id from ${products}
       where tenant_id = ${tenantId}
         and source = ${platform}
         and status <> 'archived'
         and (last_seen_at is null or last_seen_at < ${syncStartedAt.toISOString()}::timestamptz)`);
    return (rows.rows as Array<{ id: string }>).map((r) => r.id);
  });
}

/** Update the connection's status/currency/last_sync_at bookkeeping. */
async function markConnection(
  tenantId: string,
  connectionId: string,
  patch: { status?: string; lastSyncAt?: Date; currency?: string },
): Promise<void> {
  await withTenant(tenantId, async (tx) => {
    const { and, eq } = drizzleOperators();
    const set: Record<string, unknown> = {};
    if (patch.status !== undefined) set["status"] = patch.status;
    if (patch.lastSyncAt !== undefined) set["lastSyncAt"] = patch.lastSyncAt;
    if (patch.currency !== undefined) set["currency"] = patch.currency;
    if (Object.keys(set).length === 0) return;
    await tx
      .update(catalogConnections)
      .set(set)
      .where(and(eq(catalogConnections.id, connectionId), eq(catalogConnections.tenantId, tenantId)));
  });
}

// ---------------------------------------------------------------------------
// §3 category-tree upsert (phase 1) + flat product-embedded categories (phase 3).
// ---------------------------------------------------------------------------

/**
 * §3 category-tree upsert. Under the tree advisory lock:
 *  - topological order on parentExternalId (parents before children);
 *  - missing/unresolvable parentExternalId → attach at ROOT + warning;
 *  - cycle via visited-set on the parent chain → break the edge (node becomes
 *    root) + warning;
 *  - nodes deeper than 6 → CLAMP by reparenting to a depth-6 ancestor + warning;
 *  - sibling slug collisions → §1 -2/-3 suffix rule (ensureUniqueSiblingSlugTx).
 * All anomalies are per-run WARNINGS, NEVER upsertErrors — a category anomaly
 * must never flip the connection to failed or block the product phase.
 * Upsert key: (tenant_id, source=platform, external_id). Returns externalId →
 * local id.
 */
async function upsertCategoryTree(
  tenantId: string,
  platform: string,
  nodes: readonly NormalizedCategoryNode[],
  warn: (m: string) => void,
): Promise<Map<string, string>> {
  const idByExt = new Map<string, string>();
  if (nodes.length === 0) return idByExt;

  const byExt = new Map(nodes.map((n) => [n.externalId, n]));
  const depth = new Map<string, number>();
  const finalParentExt = new Map<string, string | null>();
  const state = new Map<string, "resolving" | "done">();

  /** Walk up finalParentExt from `ext` to the ancestor sitting at `target` depth. */
  const ancestorAtDepth = (ext: string, target: number): string => {
    let cur = ext;
    while ((depth.get(cur) ?? 1) > target) {
      const p = finalParentExt.get(cur);
      if (p == null) break;
      cur = p;
    }
    return cur;
  };

  /** Memoized resolve — returns node depth (1-based) or -1 when a cycle is in progress. */
  const resolve = (ext: string): number => {
    const done = depth.get(ext);
    if (done !== undefined) return done;
    if (state.get(ext) === "resolving") return -1; // cycle sentinel
    state.set(ext, "resolving");
    const node = byExt.get(ext)!;
    let pExt = node.parentExternalId ?? null;
    let d: number;
    let fp: string | null;
    if (pExt === null) {
      d = 1;
      fp = null;
    } else if (!byExt.has(pExt)) {
      warn(`category parent not found: ${pExt} (attached ${ext} at root)`);
      d = 1;
      fp = null;
    } else {
      const pd = resolve(pExt);
      if (pd === -1) {
        warn(`category cycle detected at ${ext}; broke edge to ${pExt}`);
        d = 1;
        fp = null;
      } else {
        d = pd + 1;
        fp = pExt;
        if (d > MAX_TREE_DEPTH) {
          fp = ancestorAtDepth(pExt, MAX_TREE_DEPTH - 1);
          d = MAX_TREE_DEPTH;
          warn(`category depth exceeds ${MAX_TREE_DEPTH} at ${ext}; clamped`);
        }
      }
    }
    depth.set(ext, d);
    finalParentExt.set(ext, fp);
    state.set(ext, "done");
    return d;
  };
  for (const n of nodes) resolve(n.externalId);

  // Upsert parents before children so parent_id FKs resolve.
  const ordered = [...byExt.keys()].sort((a, b) => (depth.get(a)! - depth.get(b)!));

  await withTenant(tenantId, async (tx) => {
    await claimCategoryTree(tx, tenantId);
    for (const ext of ordered) {
      const node = byExt.get(ext)!;
      const fpExt = finalParentExt.get(ext) ?? null;
      const parentLocalId = fpExt === null ? null : (idByExt.get(fpExt) ?? null);
      const base = slugifyCatalogName(node.name);
      const existing = await tx.execute(sql`
        select id::text as id from categories
         where tenant_id = ${tenantId} and source = ${platform} and external_id = ${ext}
         limit 1`);
      const existingId = (existing.rows[0] as { id: string } | undefined)?.id;
      if (existingId) {
        const slug = await ensureUniqueSiblingSlugTx(tx, tenantId, parentLocalId, base, existingId);
        await tx.execute(sql`
          update categories set name = ${node.name}, slug = ${slug},
            parent_id = ${parentLocalId}, position = ${node.position ?? 0}, updated_at = now()
           where id = ${existingId} and tenant_id = ${tenantId}`);
        idByExt.set(ext, existingId);
      } else {
        const slug = await ensureUniqueSiblingSlugTx(tx, tenantId, parentLocalId, base);
        const ins = await tx.execute(sql`
          insert into categories (tenant_id, name, slug, parent_id, position, source, external_id)
          values (${tenantId}, ${node.name}, ${slug}, ${parentLocalId}, ${node.position ?? 0}, ${platform}, ${ext})
          returning id::text as id`);
        idByExt.set(ext, (ins.rows[0] as { id: string }).id);
      }
    }
  });
  return idByExt;
}

/**
 * Phase 3: flat-upsert (at ROOT) every product-embedded category not already in
 * the fetched tree. externalId-keyed refs upsert by (tenant, source,
 * external_id); name-only refs match/create a root category by lowercased name.
 * Populates both maps so phase-4 resolution is a pure lookup.
 */
async function ensureEmbeddedCategories(
  tenantId: string,
  platform: string,
  fetched: readonly NormalizedProduct[],
  extToLocal: Map<string, string>,
  nameToLocal: Map<string, string>,
): Promise<void> {
  // Collect the refs that still need a local id (deduped).
  const missingExt = new Map<string, string>(); // externalId → name
  const missingName = new Set<string>(); // lowercased name (name-only refs)
  for (const np of fetched) {
    for (const ref of np.categories ?? []) {
      if (ref.externalId) {
        if (!extToLocal.has(ref.externalId) && !missingExt.has(ref.externalId)) {
          missingExt.set(ref.externalId, ref.name);
        }
      } else {
        const key = ref.name.trim().toLowerCase();
        if (key.length > 0 && !nameToLocal.has(key)) missingName.add(key);
      }
    }
  }
  if (missingExt.size === 0 && missingName.size === 0) return;

  await withTenant(tenantId, async (tx) => {
    await claimCategoryTree(tx, tenantId);
    for (const [ext, name] of missingExt) {
      const base = slugifyCatalogName(name);
      const existing = await tx.execute(sql`
        select id::text as id from categories
         where tenant_id = ${tenantId} and source = ${platform} and external_id = ${ext}
         limit 1`);
      const existingId = (existing.rows[0] as { id: string } | undefined)?.id;
      if (existingId) {
        extToLocal.set(ext, existingId);
        continue;
      }
      const slug = await ensureUniqueSiblingSlugTx(tx, tenantId, null, base);
      const ins = await tx.execute(sql`
        insert into categories (tenant_id, name, slug, parent_id, source, external_id)
        values (${tenantId}, ${name}, ${slug}, null, ${platform}, ${ext})
        returning id::text as id`);
      extToLocal.set(ext, (ins.rows[0] as { id: string }).id);
    }
    for (const key of missingName) {
      const existing = await tx.execute(sql`
        select id::text as id from categories
         where tenant_id = ${tenantId} and source = ${platform}
           and parent_id is null and lower(name) = ${key}
         limit 1`);
      const existingId = (existing.rows[0] as { id: string } | undefined)?.id;
      if (existingId) {
        nameToLocal.set(key, existingId);
        continue;
      }
      const slug = await ensureUniqueSiblingSlugTx(tx, tenantId, null, slugifyCatalogName(key));
      const ins = await tx.execute(sql`
        insert into categories (tenant_id, name, slug, parent_id, source, external_id)
        values (${tenantId}, ${key}, ${slug}, null, ${platform}, null)
        returning id::text as id`);
      nameToLocal.set(key, (ins.rows[0] as { id: string }).id);
    }
  });
}

/** Phase 4 (pure): resolve a product's category refs to local ids, path-ordered. */
function resolveCategoryIds(
  np: NormalizedProduct,
  extToLocal: Map<string, string>,
  nameToLocal: Map<string, string>,
): string[] {
  const ids: string[] = [];
  for (const ref of np.categories ?? []) {
    const id = ref.externalId
      ? extToLocal.get(ref.externalId)
      : nameToLocal.get(ref.name.trim().toLowerCase());
    if (id && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

/** Resolve brandRef + tags to local ids in one transaction (match-or-create). */
async function resolveBrandAndTags(
  tenantId: string,
  platform: string,
  np: NormalizedProduct,
): Promise<{ brandId?: string; tagIds?: string[] }> {
  const brandName = np.brandRef?.name?.trim();
  const tagNames = (np.tags ?? []).filter((t) => t.trim().length > 0);
  if (!brandName && tagNames.length === 0) return {};
  return withTenant(tenantId, async (tx) => {
    const out: { brandId?: string; tagIds?: string[] } = {};
    if (brandName) out.brandId = await matchOrCreateBrandTx(tx, tenantId, brandName, platform);
    if (tagNames.length > 0) out.tagIds = await matchOrCreateTagsTx(tx, tenantId, tagNames, platform);
    return out;
  });
}

/** Images sorted by position (stable), for both the service call and variant linking. */
function sortedImages(np: NormalizedProduct): NonNullable<NormalizedProduct["images"]> {
  return [...(np.images ?? [])].sort((a, b) => a.position - b.position);
}

/**
 * Post-write: link product_images rows to their local variant id (the adapter
 * emits variantExternalId; the local id only exists after the variant write).
 * Matches by array position (the service stores position = array index).
 */
async function linkVariantImages(
  tenantId: string,
  productId: string,
  imgs: NonNullable<NormalizedProduct["images"]>,
  extVarToLocal: Map<string, string>,
): Promise<void> {
  const updates: { pos: number; variantId: string }[] = [];
  imgs.forEach((img, i) => {
    const vid = img.variantExternalId ? extVarToLocal.get(img.variantExternalId) : undefined;
    if (vid) updates.push({ pos: i, variantId: vid });
  });
  if (updates.length === 0) return;
  await withTenant(tenantId, async (tx) => {
    for (const u of updates) {
      await tx.execute(sql`
        update product_images set variant_id = ${u.variantId}
         where tenant_id = ${tenantId} and product_id = ${productId} and position = ${u.pos}`);
    }
    for (const vid of new Set(updates.map((u) => u.variantId))) {
      await tx.execute(sql`
        update product_variants v set image_url = (
          select url from product_images
           where tenant_id = ${tenantId} and product_id = ${productId} and variant_id = ${vid}
           order by position asc limit 1)
         where v.id = ${vid} and v.tenant_id = ${tenantId}`);
    }
  });
}

/** Cheapest effective unit price (integer cents) across a product's active variants, or null. */
async function cheapestEffectiveCents(
  tenantId: string,
  productId: string,
  now: Date,
): Promise<number | null> {
  return withTenant(tenantId, async (tx) => {
    const vres = await tx.execute(sql`
      select id::text as id, price, sale_price as "salePrice",
             sale_starts_at as "saleStartsAt", sale_ends_at as "saleEndsAt", currency
        from product_variants
       where tenant_id = ${tenantId} and product_id = ${productId} and active = true`);
    const vrows = vres.rows as Array<{
      id: string;
      price: string;
      salePrice: string | null;
      saleStartsAt: string | Date | null;
      saleEndsAt: string | Date | null;
      currency: string;
    }>;
    if (vrows.length === 0) return null;
    const tres = await tx.execute(sql`
      select variant_id::text as "variantId", min_qty as "minQty", unit_price as "unitPrice", currency
        from price_tiers
       where tenant_id = ${tenantId}
         and variant_id in (
           select id from product_variants where tenant_id = ${tenantId} and product_id = ${productId})`);
    const tiersByVariant = new Map<string, EffectiveTier[]>();
    for (const t of tres.rows as Array<{ variantId: string; minQty: number; unitPrice: string; currency: string }>) {
      const list = tiersByVariant.get(t.variantId) ?? [];
      list.push({ minQty: Number(t.minQty), unitPrice: t.unitPrice, currency: t.currency });
      tiersByVariant.set(t.variantId, list);
    }
    const toDate = (v: string | Date | null): Date | null => (v == null ? null : v instanceof Date ? v : new Date(v));
    let min: number | null = null;
    for (const v of vrows) {
      const ev: EffectivePriceVariant = {
        price: v.price,
        salePrice: v.salePrice,
        saleStartsAt: toDate(v.saleStartsAt),
        saleEndsAt: toDate(v.saleEndsAt),
        currency: v.currency,
      };
      const eff = effectiveUnitPrice(ev, tiersByVariant.get(v.id) ?? [], 1, now);
      if (eff === null) continue;
      min = min === null ? eff.cents : Math.min(min, eff.cents);
    }
    return min;
  });
}

// ---------------------------------------------------------------------------
// Product write (create-or-update with the raced-create belt).
// ---------------------------------------------------------------------------

interface WriteOutcome {
  product: ProductWithVariants;
  created: boolean;
  updated: boolean;
}

/**
 * Create or update one product by (tenant, source, external_id). The raced-create
 * belt (§11.2): a concurrent run may create the SAME key between findExisting and
 * insert — a benign 23505 that we resolve into an UPDATE, never a spurious
 * `failed`. Returns null when the row vanished mid-update (raced deletion).
 */
async function writeProduct(
  tenantId: string,
  platform: string,
  externalId: string,
  buildCreate: () => Record<string, unknown>,
  buildUpdate: (type: "simple" | "variable" | "external") => Record<string, unknown>,
  currencyOverride: string | undefined,
  warnings: string[],
): Promise<WriteOutcome | null> {
  const wopts = {
    refreshToolDesc: false,
    ...(currencyOverride ? { currencyOverride } : {}),
  };
  const existing = await findExisting(tenantId, platform, externalId);
  if (!existing) {
    try {
      const p = await createProduct(tenantId, buildCreate(), wopts);
      return { product: p, created: true, updated: false };
    } catch (err) {
      if (!(isCoreError(err) && err.code === "conflict")) throw err;
      const raced = await findExisting(tenantId, platform, externalId);
      if (!raced) throw err;
      const p = await updateProduct(
        tenantId,
        raced.id,
        buildUpdate(raced.productType as "simple" | "variable" | "external"),
        wopts,
      );
      if (!p) {
        warnings.push(`product ${externalId}: vanished during raced update`);
        return null;
      }
      return { product: p, created: false, updated: true };
    }
  }
  const p = await updateProduct(
    tenantId,
    existing.id,
    buildUpdate(existing.productType as "simple" | "variable" | "external"),
    wopts,
  );
  if (!p) {
    warnings.push(`product ${externalId}: vanished during update`);
    return null;
  }
  return { product: p, created: false, updated: true };
}

/** Build the extVariantId → local variant id map from a written product. */
function variantMap(product: ProductWithVariants): Map<string, string> {
  const m = new Map<string, string>();
  for (const v of product.variants) {
    if (v.externalId != null) m.set(v.externalId, v.id);
  }
  return m;
}

/** A blank/absent price on the single default variant (external no-price case). */
function isBlankPriced(np: NormalizedProduct): boolean {
  const v = np.variants[0];
  return !v || v.price == null || String(v.price).trim() === "";
}

/** Grouped parent: empty variants + at least one grouped_child relation (§3). */
function isHeldGroupedParent(np: NormalizedProduct): boolean {
  return np.variants.length === 0 && (np.relations ?? []).some((r) => r.type === "grouped_child");
}

/**
 * Run one full mark-and-sweep sync for a connection. Never throws for an ordinary
 * outcome (no adapter / disabled / empty feed / fetch error / wipeout guard) — it
 * returns a typed SyncResult and records the failed state where §11.2 requires
 * the banner.
 */
export async function syncCatalog(
  tenantId: string,
  connectionId: string,
  opts: SyncCatalogOptions = {},
): Promise<SyncResult> {
  const registry = opts.registry ?? catalogAdapterRegistry;
  const log = opts.logger ?? noopLog;
  const now = opts.now ?? (() => new Date());
  const wipeoutRatio = opts.wipeoutRatio ?? DEFAULT_WIPEOUT_RATIO;
  const wipeoutMinPrior = opts.wipeoutMinPrior ?? DEFAULT_WIPEOUT_MIN_PRIOR;

  const connection = await resolveCatalogConnection(tenantId, connectionId);
  if (!connection) return emptyResult("not_found");
  if (connection.status === "disabled") return emptyResult("skipped", "disabled");

  const adapter = registry.get(connection.platform);
  if (!adapter) {
    log({ event: "sync_skipped", connectionId, platform: connection.platform, reason: "no_adapter" });
    return emptyResult("skipped", "no_adapter");
  }

  const platform = connection.platform;
  const runId = randomUUIDLocal();
  const syncStartedAt = now();
  const warnings: string[] = [];
  const warn = (m: string): void => {
    warnings.push(m);
  };

  const priorActive = await countActive(tenantId, platform);

  // (1) category tree — anomalies are warnings, never a failed connection.
  const extToLocal = new Map<string, string>();
  const nameToLocal = new Map<string, string>();
  if (typeof adapter.fetchCategories === "function") {
    try {
      const nodes = await adapter.fetchCategories(connection.credentials, {
        connection,
        currency: connection.currency,
        ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
        logger: log,
      });
      const tree = await upsertCategoryTree(tenantId, platform, nodes, warn);
      for (const [ext, id] of tree) extToLocal.set(ext, id);
    } catch (err) {
      warn(`category fetch failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // (2) fetch products — a fetch failure marks the connection failed, no sweep.
  let fetched: NormalizedProduct[];
  try {
    fetched = await adapter.fetchProducts(connection.credentials, {
      connection,
      currency: connection.currency,
      ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
      logger: log,
    });
  } catch (err) {
    log({ event: "sync_fetch_failed", connectionId, platform, error: err instanceof Error ? err.message : String(err) });
    await markConnection(tenantId, connectionId, { status: "failed" });
    return emptyResult("failed", "fetch_error");
  }

  // Wipeout guard (part 1): an empty feed must never sweep the catalog.
  if (fetched.length === 0) {
    log({ event: "sync_empty_feed", connectionId, platform, priorActive });
    await markConnection(tenantId, connectionId, { status: "failed" });
    return emptyResult("failed", "empty_feed");
  }

  // Store currency: the first row that reports a valid ISO code (used for the
  // sync-only currencyOverride on every write, incl. grouped derivations).
  let storeCurrency: string | null = null;
  for (const np of fetched) {
    if (np.currency != null) {
      const c = normalizeStoreCurrency(np.currency);
      if (c !== null) {
        storeCurrency = c;
        break;
      }
    }
  }
  const currencyOverride = storeCurrency ?? undefined;

  // (3) flat-upsert product-embedded categories not covered by the tree.
  await ensureEmbeddedCategories(tenantId, platform, fetched, extToLocal, nameToLocal);

  // (4) per-product upsert (+ mark) — grouped parents held out.
  const productIdByExternal = new Map<string, string>();
  const heldGroupedParents: NormalizedProduct[] = [];
  let created = 0;
  let updated = 0;
  let upsertErrors = 0;

  for (const np of fetched) {
    if (isHeldGroupedParent(np)) {
      heldGroupedParents.push(np);
      continue;
    }
    if (np.productType === "external" && isBlankPriced(np)) {
      warn(`product ${np.externalId}: external product has no price — skipped`);
      continue;
    }
    try {
      const categoryIds = resolveCategoryIds(np, extToLocal, nameToLocal);
      const { brandId, tagIds } = await resolveBrandAndTags(tenantId, platform, np);
      const imgs = sortedImages(np);
      const resolvedFields = {
        ...(categoryIds.length > 0 ? { categoryIds } : {}),
        ...(tagIds && tagIds.length > 0 ? { tagIds } : {}),
        ...(brandId ? { brandId } : {}),
        ...(imgs.length > 0 ? { images: imgs.map((i) => ({ url: i.url, ...(i.alt != null ? { alt: i.alt } : {}) })) } : {}),
      };
      const res = await writeProduct(
        tenantId,
        platform,
        np.externalId,
        () => ({ ...toCreateProductInput(np, platform), ...resolvedFields }),
        (type) => ({ ...toUpdateProductInput(np, type), ...resolvedFields }),
        currencyOverride,
        warnings,
      );
      if (!res) {
        upsertErrors++;
        continue;
      }
      if (res.created) created++;
      else updated++;
      productIdByExternal.set(np.externalId, res.product.id);
      await stampSeen(tenantId, res.product.id, syncStartedAt);
      if (imgs.some((i) => i.variantExternalId)) {
        await linkVariantImages(tenantId, res.product.id, imgs, variantMap(res.product));
      }
    } catch (err) {
      upsertErrors++;
      const msg = err instanceof Error ? err.message : String(err);
      warn(`product ${np.externalId}: ${msg}`);
      log({ event: "sync_product_error", connectionId, platform, externalId: np.externalId, error: msg });
    }
  }

  // (5a) grouped parents — derive display price from resolved members, upsert.
  for (const parent of heldGroupedParents) {
    const memberExtIds = (parent.relations ?? []).filter((r) => r.type === "grouped_child").map((r) => r.externalId);
    const memberIds = memberExtIds.map((ext) => productIdByExternal.get(ext)).filter((v): v is string => v != null);
    let minCents: number | null = null;
    for (const mid of memberIds) {
      const c = await cheapestEffectiveCents(tenantId, mid, syncStartedAt);
      if (c !== null) minCents = minCents === null ? c : Math.min(minCents, c);
    }
    if (minCents === null) {
      const existing = await findExisting(tenantId, platform, parent.externalId);
      if (existing) {
        // Already synced: keep last derived price, but MUST still mark seen so the
        // products-only sweep does not archive a parent still present in the feed.
        await stampSeen(tenantId, existing.id, syncStartedAt);
        productIdByExternal.set(parent.externalId, existing.id);
        warn(`grouped parent ${parent.externalId}: members unresolvable — kept prior derived price`);
      } else {
        warn(`grouped parent ${parent.externalId}: no resolved members — skipped`);
      }
      continue;
    }
    const derived = centsToMoney(minCents);
    const synthetic: NormalizedProduct = {
      ...parent,
      productType: "simple",
      variants: [{ externalId: `${parent.externalId}-grouped`, price: derived }],
    };
    try {
      const categoryIds = resolveCategoryIds(parent, extToLocal, nameToLocal);
      const { brandId, tagIds } = await resolveBrandAndTags(tenantId, platform, parent);
      const imgs = sortedImages(parent);
      const resolvedFields = {
        ...(categoryIds.length > 0 ? { categoryIds } : {}),
        ...(tagIds && tagIds.length > 0 ? { tagIds } : {}),
        ...(brandId ? { brandId } : {}),
        ...(imgs.length > 0 ? { images: imgs.map((i) => ({ url: i.url, ...(i.alt != null ? { alt: i.alt } : {}) })) } : {}),
      };
      const res = await writeProduct(
        tenantId,
        platform,
        parent.externalId,
        () => ({ ...toCreateProductInput(synthetic, platform), ...resolvedFields }),
        (type) => ({ ...toUpdateProductInput(synthetic, type), ...resolvedFields }),
        currencyOverride,
        warnings,
      );
      if (!res) continue;
      if (res.created) created++;
      else updated++;
      productIdByExternal.set(parent.externalId, res.product.id);
      await stampSeen(tenantId, res.product.id, syncStartedAt);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      warn(`grouped parent ${parent.externalId}: ${msg}`);
    }
  }

  // (6a) upsert-error guard — an incomplete local mirror must not sweep.
  if (upsertErrors > 0) {
    log({ event: "sync_sweep_skipped", connectionId, platform, reason: "upsert_errors", upsertErrors });
    await markConnection(tenantId, connectionId, {
      status: "failed",
      lastSyncAt: syncStartedAt,
      ...(storeCurrency ? { currency: storeCurrency } : {}),
    });
    return {
      status: "failed",
      reason: "upsert_errors",
      fetched: fetched.length,
      created,
      updated,
      deactivated: 0,
      relationsUpserted: 0,
      relationsSwept: 0,
      warnings,
    };
  }

  // (5b + 5c) relations second pass + run-tag sweep.
  const { relationsUpserted, relationsSwept } = await runRelationsPass(
    tenantId,
    platform,
    runId,
    fetched,
    productIdByExternal,
    warn,
  );

  // (6) product sweep — after a CLEAN upsert only.
  const candidates = await findSweepCandidates(tenantId, platform, syncStartedAt);

  // Wipeout guard (part 2): a large drop vs the prior run is a truncated feed.
  if (priorActive >= wipeoutMinPrior && candidates.length > priorActive * wipeoutRatio) {
    log({ event: "sync_wipeout_guard", connectionId, platform, priorActive, wouldDeactivate: candidates.length });
    await markConnection(tenantId, connectionId, {
      status: "failed",
      lastSyncAt: syncStartedAt,
      ...(storeCurrency ? { currency: storeCurrency } : {}),
    });
    return {
      status: "failed",
      reason: "wipeout_guard",
      fetched: fetched.length,
      created,
      updated,
      deactivated: 0,
      relationsUpserted,
      relationsSwept,
      warnings,
    };
  }

  let deactivated = 0;
  for (const id of candidates) {
    const d = await deactivateProduct(tenantId, id, { refreshToolDesc: false });
    if (d) deactivated++;
  }

  await markConnection(tenantId, connectionId, {
    status: "active",
    lastSyncAt: syncStartedAt,
    ...(storeCurrency ? { currency: storeCurrency } : {}),
  });
  log({ event: "sync_complete", connectionId, platform, fetched: fetched.length, created, updated, deactivated });

  // §4 sync-time cache: the per-product writes ran with refreshToolDesc=false, so
  // recompute the TENANT_TOOL_DESC line ONCE now that the catalog change landed.
  if (created > 0 || updated > 0 || deactivated > 0) {
    await refreshTenantToolDescBestEffort(tenantId);
  }

  return {
    status: "synced",
    fetched: fetched.length,
    created,
    updated,
    deactivated,
    relationsUpserted,
    relationsSwept,
    warnings,
  };
}

/**
 * §3 relations second pass. After all products (incl. held grouped parents)
 * upsert, resolve each product's relations[{type, externalId, qty?}] to local ids
 * via the (tenant, source, external_id) key. Every resolved row upserts with
 * source=platform and sync_run_id=runId; the guarded WHERE means a MANUAL row
 * (source='manual', sync_run_id NULL) SHADOWS the platform-emitted pair — it keeps
 * source='manual'/NULL run id, so the run-tag sweep never deletes the merchant's
 * curation. Unresolvable targets are DROPPED with a per-item warning (never an
 * upsertError). Self-references skip silently. REMOVAL is mark-and-sweep BY RUN
 * TAG: platform rows whose sync_run_id IS DISTINCT FROM runId are deleted; manual
 * rows are never touched.
 */
async function runRelationsPass(
  tenantId: string,
  platform: string,
  runId: string,
  fetched: readonly NormalizedProduct[],
  productIdByExternal: Map<string, string>,
  warn: (m: string) => void,
): Promise<{ relationsUpserted: number; relationsSwept: number }> {
  return withTenant(tenantId, async (tx) => {
    let relationsUpserted = 0;
    for (const np of fetched) {
      const srcId = productIdByExternal.get(np.externalId);
      if (!srcId || !np.relations || np.relations.length === 0) continue;
      let position = 0;
      for (const rel of np.relations) {
        const targetId = productIdByExternal.get(rel.externalId);
        if (!targetId) {
          warn(`relation target not found: ${rel.externalId}`);
          position++;
          continue;
        }
        if (targetId === srcId) {
          position++;
          continue; // self-reference — skip silently
        }
        await tx.execute(sql`
          insert into product_relations
            (tenant_id, product_id, related_product_id, relation, position, qty, source, sync_run_id)
          values (${tenantId}, ${srcId}, ${targetId}, ${rel.type}, ${position}, ${rel.qty ?? null}, ${platform}, ${runId})
          on conflict (product_id, related_product_id, relation) do update
            set sync_run_id = excluded.sync_run_id, position = excluded.position,
                qty = excluded.qty, source = excluded.source
            where product_relations.source <> 'manual'`);
        relationsUpserted++;
        position++;
      }
    }
    const del = await tx.execute(sql`
      delete from product_relations
       where tenant_id = ${tenantId} and source = ${platform}
         and sync_run_id is distinct from ${runId}`);
    const relationsSwept = (del as { rowCount?: number | null }).rowCount ?? 0;
    return { relationsUpserted, relationsSwept };
  });
}

/** crypto.randomUUID indirection (kept local so the top of the module reads clean). */
function randomUUIDLocal(): string {
  return globalThis.crypto.randomUUID();
}
