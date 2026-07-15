/**
 * DB-backed syncCatalog tests (§11.2). Run against the dev `chaty` database
 * (DATABASE_URL, RLS-bound chaty_app) with a throwaway tenant + a real
 * catalog_connections row (ENCRYPTED credentials), cleaned up via the tenants FK
 * cascade. The store is a MockCatalogAdapter — we assert the dispatcher's
 * upsert + mark-and-sweep + wipeout guard, not any live platform.
 *
 * Requires the fake-embeddings belt (createProduct syncs a pointer chunk):
 * EMBEDDINGS_PROVIDER=fake ALLOW_FAKE_EMBEDDINGS=1 (vitest.setup loads .env; CI
 * sets these). CREDENTIAL_MASTER_KEY (from .env) decrypts the connection creds.
 */
import { catalogConnections, closePools, getAppDb, products, tenants, withTenant } from "@chaty/db";
import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { encryptCredential } from "../crypto/credential";
import { drizzleOperators } from "../products/operators";
import { CatalogAdapterRegistry } from "./registry";
import { MockCatalogAdapter } from "./mock-adapter";
import { syncCatalog } from "./sync";
import type { CatalogAdapter, CatalogPlatform, NormalizedProduct } from "./types";

/**
 * An adapter whose fetchProducts blocks until `parties` syncs have all reached
 * it, then releases them together — so two concurrent syncCatalog runs enter the
 * upsert loop at the same time and genuinely race the findExisting→createProduct
 * step (the §11.2 TOCTOU under test), rather than serializing by luck.
 */
class BarrierAdapter implements CatalogAdapter {
  readonly platform: CatalogPlatform = "woocommerce";
  private arrived = 0;
  private readonly waiters: Array<() => void> = [];
  constructor(
    private readonly products: NormalizedProduct[],
    private readonly parties: number,
  ) {}
  async fetchProducts(): Promise<NormalizedProduct[]> {
    this.arrived += 1;
    if (this.arrived >= this.parties) {
      for (const release of this.waiters.splice(0)) release();
    } else {
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
    return this.products;
  }
}

const db = getAppDb();
const createdTenantIds: string[] = [];

async function makeTenant(): Promise<string> {
  const suffix = randomUUID();
  const [row] = await db
    .insert(tenants)
    .values({
      name: "Catalog Sync Test",
      slug: `cat-sync-${suffix}`,
      publicKey: `pk_test_cat_${suffix}`,
      settings: { currency: "usd" },
    })
    .returning({ id: tenants.id });
  createdTenantIds.push(row!.id);
  return row!.id;
}

async function makeConnection(tenantId: string, platform: "woocommerce" | "shopify" | "cscart" = "woocommerce"): Promise<string> {
  return withTenant(tenantId, async (tx) => {
    const [row] = await tx
      .insert(catalogConnections)
      .values({
        tenantId,
        platform,
        credentials: encryptCredential({ consumerKey: "ck_x", consumerSecret: "cs_y" }),
      })
      .returning({ id: catalogConnections.id });
    return row!.id;
  });
}

function simple(externalId: string, name: string, price: string): NormalizedProduct {
  return {
    externalId,
    name,
    productType: "simple",
    currency: "EUR",
    variants: [{ externalId: `${externalId}-v`, price, stockStatus: "in_stock", stockQty: 5 }],
  };
}

async function listProducts(tenantId: string, platform = "woocommerce") {
  return withTenant(tenantId, async (tx) => {
    const { and, eq } = drizzleOperators();
    return tx
      .select({ id: products.id, externalId: products.externalId, active: products.active, name: products.name, currency: products.currency, lastSeenAt: products.lastSeenAt })
      .from(products)
      .where(and(eq(products.tenantId, tenantId), eq(products.source, platform)));
  });
}

async function connectionRow(tenantId: string, connectionId: string) {
  return withTenant(tenantId, async (tx) => {
    const { eq } = drizzleOperators();
    const rows = await tx
      .select({ status: catalogConnections.status, currency: catalogConnections.currency, lastSyncAt: catalogConnections.lastSyncAt })
      .from(catalogConnections)
      .where(eq(catalogConnections.id, connectionId));
    return rows[0]!;
  });
}

afterAll(async () => {
  if (createdTenantIds.length > 0) {
    const { inArray } = drizzleOperators();
    await db.delete(tenants).where(inArray(tenants.id, createdTenantIds));
  }
  await closePools();
});

describe("syncCatalog — create + mark", () => {
  it("upserts a fresh feed through the product service, stamps last_seen_at, records store currency", async () => {
    const tenantId = await makeTenant();
    const connId = await makeConnection(tenantId);
    const registry = new CatalogAdapterRegistry();
    registry.register(new MockCatalogAdapter({ platform: "woocommerce", products: [simple("W-1", "Mug", "9.99"), simple("W-2", "Cup", "4.50")] }));

    const res = await syncCatalog(tenantId, connId, { registry, now: () => new Date("2026-07-10T10:00:00Z") });
    expect(res.status).toBe("synced");
    expect(res.created).toBe(2);
    expect(res.updated).toBe(0);
    expect(res.deactivated).toBe(0);

    const rows = await listProducts(tenantId);
    expect(rows.length).toBe(2);
    expect(rows.every((r) => r.active)).toBe(true);
    expect(rows.every((r) => r.lastSeenAt !== null)).toBe(true);
    // v1.3 §3: synced rows now carry the STORE currency (currencyOverride) — the
    // adapter reported EUR, so products AND the connection both record EUR.
    expect(rows.every((r) => r.currency === "EUR")).toBe(true);
    const conn = await connectionRow(tenantId, connId);
    expect(conn.status).toBe("active");
    expect(conn.currency).toBe("EUR");
    expect(conn.lastSyncAt).not.toBeNull();
  });
});

describe("syncCatalog — update-in-place + sweep", () => {
  it("updates the same row on re-sync and sweeps an upstream-deleted product", async () => {
    const tenantId = await makeTenant();
    const connId = await makeConnection(tenantId);
    const adapter = new MockCatalogAdapter({ platform: "woocommerce", products: [simple("W-1", "Mug", "9.99"), simple("W-2", "Cup", "4.50")] });
    const registry = new CatalogAdapterRegistry();
    registry.register(adapter);

    await syncCatalog(tenantId, connId, { registry, now: () => new Date("2026-07-10T10:00:00Z") });
    const before = await listProducts(tenantId);
    const w1Before = before.find((r) => r.externalId === "W-1")!;

    // W-2 disappears upstream; W-1 gets a new price.
    adapter.setProducts([simple("W-1", "Mug", "12.99")]);
    const res = await syncCatalog(tenantId, connId, { registry, now: () => new Date("2026-07-10T11:00:00Z") });
    expect(res.status).toBe("synced");
    expect(res.updated).toBe(1);
    expect(res.created).toBe(0);
    expect(res.deactivated).toBe(1);

    const after = await listProducts(tenantId);
    const w1After = after.find((r) => r.externalId === "W-1")!;
    const w2After = after.find((r) => r.externalId === "W-2")!;
    expect(w1After.id).toBe(w1Before.id); // upsert-in-place, id preserved
    expect(w1After.active).toBe(true);
    expect(w2After.active).toBe(false); // swept
  });
});

describe("syncCatalog — guards (never crash, never mass-delete)", () => {
  it("empty feed → failed(empty_feed), no sweep, connection marked failed", async () => {
    const tenantId = await makeTenant();
    const connId = await makeConnection(tenantId);
    const adapter = new MockCatalogAdapter({ platform: "woocommerce", products: [simple("W-1", "Mug", "9.99")] });
    const registry = new CatalogAdapterRegistry();
    registry.register(adapter);
    await syncCatalog(tenantId, connId, { registry, now: () => new Date("2026-07-10T10:00:00Z") });

    adapter.setProducts([]); // truncated / empty feed
    const res = await syncCatalog(tenantId, connId, { registry, now: () => new Date("2026-07-10T11:00:00Z") });
    expect(res.status).toBe("failed");
    expect(res.reason).toBe("empty_feed");
    const rows = await listProducts(tenantId);
    expect(rows.every((r) => r.active)).toBe(true); // NOT swept
    expect((await connectionRow(tenantId, connId)).status).toBe("failed");
  });

  it("fetch error → failed(fetch_error), connection marked failed", async () => {
    const tenantId = await makeTenant();
    const connId = await makeConnection(tenantId);
    const registry = new CatalogAdapterRegistry();
    registry.register(new MockCatalogAdapter({ platform: "woocommerce", throwWith: "store 503" }));
    const res = await syncCatalog(tenantId, connId, { registry });
    expect(res.status).toBe("failed");
    expect(res.reason).toBe("fetch_error");
    expect((await connectionRow(tenantId, connId)).status).toBe("failed");
  });

  it("no registered adapter → skipped(no_adapter), nothing touched", async () => {
    const tenantId = await makeTenant();
    const connId = await makeConnection(tenantId);
    const res = await syncCatalog(tenantId, connId, { registry: new CatalogAdapterRegistry() });
    expect(res.status).toBe("skipped");
    expect(res.reason).toBe("no_adapter");
  });

  it("missing connection → not_found", async () => {
    const tenantId = await makeTenant();
    const res = await syncCatalog(tenantId, randomUUID(), { registry: new CatalogAdapterRegistry() });
    expect(res.status).toBe("not_found");
  });

  it("concurrency-safe: two syncs racing the same connection both succeed (no spurious failed)", async () => {
    // Regression (§11.2): a manual "Sync now" racing the nightly sync used to
    // flip the loser to `failed` via a findExisting→createProduct TOCTOU (both
    // find no row → both create → one hits the (tenant, source, external_id)
    // unique index). The BarrierAdapter forces both into the loop together to
    // provoke the race; the loser must re-resolve + UPDATE, never fail.
    const tenantId = await makeTenant();
    const connId = await makeConnection(tenantId);
    const registry = new CatalogAdapterRegistry();
    registry.register(new BarrierAdapter([simple("W-1", "Mug", "9.99")], 2));
    const now = () => new Date("2026-07-10T10:00:00Z");

    const [a, b] = await Promise.all([
      syncCatalog(tenantId, connId, { registry, now }),
      syncCatalog(tenantId, connId, { registry, now }),
    ]);

    expect(a.status).toBe("synced");
    expect(b.status).toBe("synced");
    // Between them: created exactly once, updated exactly once (the raced create
    // became an update) — and no upsert error surfaced as a warning.
    expect(a.created + b.created).toBe(1);
    expect(a.updated + b.updated).toBe(1);
    expect([...a.warnings, ...b.warnings]).toEqual([]);

    // A single product row, active, and the connection did NOT go failed.
    const rows = await listProducts(tenantId);
    expect(rows.length).toBe(1);
    expect(rows[0]!.externalId).toBe("W-1");
    expect(rows[0]!.active).toBe(true);
    expect((await connectionRow(tenantId, connId)).status).toBe("active");
  });

  it("wipeout guard: a large drop vs the prior run skips the sweep and marks failed", async () => {
    const tenantId = await makeTenant();
    const connId = await makeConnection(tenantId);
    const feed6 = Array.from({ length: 6 }, (_, i) => simple(`W-${i}`, `P${i}`, "1.00"));
    const adapter = new MockCatalogAdapter({ platform: "woocommerce", products: feed6 });
    const registry = new CatalogAdapterRegistry();
    registry.register(adapter);
    await syncCatalog(tenantId, connId, { registry, now: () => new Date("2026-07-10T10:00:00Z") });

    // Feed collapses to 1 — would deactivate 5 of 6 (> 50%): guard trips.
    adapter.setProducts([simple("W-0", "P0", "1.00")]);
    const res = await syncCatalog(tenantId, connId, { registry, now: () => new Date("2026-07-10T11:00:00Z") });
    expect(res.status).toBe("failed");
    expect(res.reason).toBe("wipeout_guard");
    expect(res.deactivated).toBe(0);
    const rows = await listProducts(tenantId);
    expect(rows.filter((r) => r.active).length).toBe(6); // none swept
    expect((await connectionRow(tenantId, connId)).status).toBe("failed");
  });
});
