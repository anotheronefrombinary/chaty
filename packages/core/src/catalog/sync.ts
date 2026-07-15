/**
 * syncCatalog — SPEC §11.2 mark-and-sweep catalog sync (the audit's fix).
 *
 * One full sync for one connection:
 *   1. resolve the connection + decrypt credentials (§14.6);
 *   2. resolve the platform adapter (none registered yet → clean skip);
 *   3. adapter.fetchProducts(creds, ctx) — a live store pull (injectable);
 *   4. UPSERT each product through the EXISTING createProduct/updateProduct
 *      service (by tenant_id, source, external_id), so every §3 invariant
 *      (≥1 variant, price_min/max recompute, attribute/option normalization,
 *      pointer chunk) holds — never a raw bulk write;
 *   5. MARK: stamp last_seen_at on every upserted product + its variants;
 *   6. SWEEP: deactivate this connection's UNSTAMPED active rows through the
 *      same deactivateProduct service (active=false, pointer chunk dropped),
 *      with the WIPEOUT GUARD — skip the sweep and mark the connection `failed`
 *      if the feed returned 0 rows or the sweep would deactivate more than a
 *      sanity fraction of the prior catalog (a truncated feed must never mass-
 *      deactivate a catalog).
 *
 * "Upsert alone never sees deletions" — an upstream-deleted product simply stops
 * appearing, so the sweep is what retires it. The per-connection log surfaces
 * "deactivated N" and the failed state raises the §11.2 failed-sync banner.
 *
 * CURRENCY (§11.2): every synced row should carry the STORE currency. The
 * product service currently stamps the tenant default (settings.currency) — it
 * takes no currency override — so synced rows get the tenant default for now and
 * catalog_connections.currency records the store currency the adapter reported.
 * FLAGGED: add an optional currency override to createProduct/updateProduct so
 * synced rows carry the store currency exactly (see the final report).
 */
import {
  products,
  productVariants,
  catalogConnections,
  withTenant,
} from "@chaty/db";
import { sql } from "drizzle-orm";
import {
  createProduct,
  deactivateProduct,
  updateProduct,
} from "../products/service";
import { refreshTenantToolDescBestEffort } from "../products/tool-desc";
import { isCoreError } from "../products/errors";
import { drizzleOperators } from "../products/operators";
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
  NormalizedProduct,
  SyncResult,
} from "./types";

/** Default wipeout-guard: skip the sweep if it would kill > half a catalog of ≥4 active rows. */
const DEFAULT_WIPEOUT_RATIO = 0.5;
const DEFAULT_WIPEOUT_MIN_PRIOR = 4;

export interface SyncCatalogOptions {
  /** Adapter registry (default = the process-wide catalogAdapterRegistry). */
  registry?: CatalogAdapterRegistry;
  /** Injected HTTP handed to the adapter (default = adapter's own global fetch). */
  fetchImpl?: CatalogFetchLike;
  /** Clock for the mark timestamp (tests). */
  now?: () => Date;
  /** Structured sync logger (never logs secrets). */
  logger?: (record: CatalogSyncLogRecord) => void;
  /** Sweep-guard fraction of the prior active catalog (default 0.5). */
  wipeoutRatio?: number;
  /** Only guard once the prior catalog had at least this many active rows (default 4). */
  wipeoutMinPrior?: number;
}

const noopLog = (_r: CatalogSyncLogRecord): void => {};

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

const emptyResult = (status: SyncResult["status"], reason?: string): SyncResult => ({
  status,
  ...(reason ? { reason } : {}),
  fetched: 0,
  created: 0,
  updated: 0,
  deactivated: 0,
  warnings: [],
});

/**
 * Run one full mark-and-sweep sync for a connection. Never throws for an
 * ordinary outcome (no adapter / disabled / empty feed / fetch error / wipeout
 * guard) — it returns a typed SyncResult and records the failed state on the
 * connection where §11.2 requires the banner.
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
    // No concrete adapter registered yet (phase-3 skeleton state) — clean skip.
    log({ event: "sync_skipped", connectionId, platform: connection.platform, reason: "no_adapter" });
    return emptyResult("skipped", "no_adapter");
  }

  const platform = connection.platform;
  const syncStartedAt = now();

  // Prior active count — the wipeout-guard baseline and a fetch-error safety net.
  const priorActive = await countActive(tenantId, platform);

  // (3) fetch — a fetch failure marks the connection failed, no sweep.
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

  // (4)+(5) upsert + mark.
  const warnings: string[] = [];
  let created = 0;
  let updated = 0;
  let upsertErrors = 0;
  let storeCurrency: string | null = null;

  for (const np of fetched) {
    if (storeCurrency === null && np.currency != null) {
      storeCurrency = normalizeStoreCurrency(np.currency);
    }
    try {
      const existing = await findExisting(tenantId, platform, np.externalId);
      let productId: string;
      if (!existing) {
        let createdId: string;
        try {
          const p = await createProduct(tenantId, toCreateProductInput(np, platform), {
            refreshToolDesc: false,
          });
          createdId = p.id;
        } catch (err) {
          // CONCURRENCY (§11.2): a manual "Sync now" racing the nightly job (or a
          // pg-boss retry) can create the SAME (tenant, source, external_id)
          // between our findExisting and this insert — a benign unique-violation,
          // not a broken feed. Re-resolve and UPDATE the row the other run just
          // created instead of counting an upsert error (which would flip the
          // connection to a spurious `failed`). Any non-conflict error rethrows to
          // the outer catch unchanged.
          if (!(isCoreError(err) && err.code === "conflict")) throw err;
          const raced = await findExisting(tenantId, platform, np.externalId);
          if (!raced) throw err;
          const p = await updateProduct(
            tenantId,
            raced.id,
            toUpdateProductInput(np, raced.productType === "variable" ? "variable" : "simple"),
            { refreshToolDesc: false },
          );
          if (!p) {
            warnings.push(`product ${np.externalId}: vanished during raced update`);
            upsertErrors++;
            continue;
          }
          await stampSeen(tenantId, p.id, syncStartedAt);
          updated++;
          continue;
        }
        productId = createdId;
        created++;
      } else {
        const p = await updateProduct(tenantId, existing.id, toUpdateProductInput(np, existing.productType === "variable" ? "variable" : "simple"), { refreshToolDesc: false });
        if (!p) {
          // Row vanished (raced deletion) — treat as a non-fatal skip.
          warnings.push(`product ${np.externalId}: vanished during update`);
          upsertErrors++;
          continue;
        }
        productId = p.id;
        updated++;
      }
      await stampSeen(tenantId, productId, syncStartedAt);
    } catch (err) {
      upsertErrors++;
      const msg = err instanceof Error ? err.message : String(err);
      warnings.push(`product ${np.externalId}: ${msg}`);
      log({ event: "sync_product_error", connectionId, platform, externalId: np.externalId, error: msg });
    }
  }

  // (6) sweep — only after a CLEAN fetch+upsert. If any product failed to upsert,
  // the local mirror is incomplete, so sweeping could deactivate a product that
  // is really present: skip the sweep and surface the warnings.
  let deactivated = 0;
  if (upsertErrors > 0) {
    log({ event: "sync_sweep_skipped", connectionId, platform, reason: "upsert_errors", upsertErrors });
    await markConnection(tenantId, connectionId, { status: "failed", lastSyncAt: syncStartedAt, ...(storeCurrency ? { currency: storeCurrency } : {}) });
    return { status: "failed", reason: "upsert_errors", fetched: fetched.length, created, updated, deactivated, warnings };
  }

  const candidates = await findSweepCandidates(tenantId, platform, syncStartedAt);

  // Wipeout guard (part 2): a large drop vs the prior run is treated as a
  // truncated feed, not a mass deletion — skip the sweep, mark failed.
  if (
    priorActive >= wipeoutMinPrior &&
    candidates.length > priorActive * wipeoutRatio
  ) {
    log({ event: "sync_wipeout_guard", connectionId, platform, priorActive, wouldDeactivate: candidates.length });
    await markConnection(tenantId, connectionId, { status: "failed", lastSyncAt: syncStartedAt, ...(storeCurrency ? { currency: storeCurrency } : {}) });
    return {
      status: "failed",
      reason: "wipeout_guard",
      fetched: fetched.length,
      created,
      updated,
      deactivated: 0,
      warnings,
    };
  }

  for (const id of candidates) {
    // Through the service: active=false + pointer chunk dropped (§7.1), never a
    // raw bulk UPDATE that would bypass the invariants.
    const d = await deactivateProduct(tenantId, id, { refreshToolDesc: false });
    if (d) deactivated++;
  }

  await markConnection(tenantId, connectionId, {
    status: "active",
    lastSyncAt: syncStartedAt,
    ...(storeCurrency ? { currency: storeCurrency } : {}),
  });
  log({ event: "sync_complete", connectionId, platform, fetched: fetched.length, created, updated, deactivated });

  // §4 sync-time cache: the per-product writes above ran with refreshToolDesc=false
  // so an n-product sync does not trigger n facet scans — recompute the
  // TENANT_TOOL_DESC line ONCE, now that the whole catalog change has landed. Only
  // when something actually changed the active set.
  if (created > 0 || updated > 0 || deactivated > 0) {
    await refreshTenantToolDescBestEffort(tenantId);
  }

  return { status: "synced", fetched: fetched.length, created, updated, deactivated, warnings };
}
