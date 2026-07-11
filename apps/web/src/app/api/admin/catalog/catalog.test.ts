/**
 * Admin catalog-connection service tests (SPEC §11.2 / §14.6) against a live DB
 * with throwaway tenants. Proves: connect stores store credentials ENCRYPTED and
 * never in plaintext; the list view returns only a MASKED, secret-free hint; ONE
 * store per platform (reconnect updates in place); "Sync now" enqueues a manual
 * job and verifies ownership (foreign id → not_found); connections are
 * tenant-scoped (foreign row invisible, foreign disconnect a uniform 404).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  catalogConnections,
  getAppDb,
  tenantMembers,
  tenants,
  user as userTable,
  withTenant,
} from "@chaty/db";
import { decryptCredential, drizzleOperators, isEncryptedCredential } from "@chaty/core";
import {
  connectCatalog,
  disconnectCatalog,
  enqueueCatalogSync,
  listCatalogConnections,
  type SendSyncJob,
} from "./_lib";

const createdUserIds: string[] = [];
const createdTenantIds: string[] = [];

async function createUser(): Promise<string> {
  const suffix = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
  const id = `u_${suffix}`;
  await getAppDb().insert(userTable).values({ id, name: `CT ${suffix}`, email: `${suffix}@example.test` });
  createdUserIds.push(id);
  return id;
}

async function createTenant(userId: string): Promise<string> {
  const suffix = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
  const [row] = await getAppDb()
    .insert(tenants)
    .values({ name: `CT ${suffix}`, slug: `ct-test-${suffix}`, publicKey: `pk_test_ct_${suffix}`, settings: {} })
    .returning({ id: tenants.id });
  const tenantId = row!.id;
  createdTenantIds.push(tenantId);
  await withTenant(tenantId, (tx) => tx.insert(tenantMembers).values({ tenantId, userId, role: "owner" }));
  return tenantId;
}

async function rawCredentials(tenantId: string, connectionId: string): Promise<string> {
  return withTenant(tenantId, async (tx) => {
    const { and, eq } = drizzleOperators();
    const rows = await tx
      .select({ credentials: catalogConnections.credentials })
      .from(catalogConnections)
      .where(and(eq(catalogConnections.id, connectionId), eq(catalogConnections.tenantId, tenantId)))
      .limit(1);
    return rows[0]!.credentials as unknown as string;
  });
}

let userId: string;
let tenantId: string;
beforeAll(async () => {
  userId = await createUser();
  tenantId = await createTenant(userId);
});

afterAll(async () => {
  const { sql } = drizzleOperators();
  const db = getAppDb();
  for (const id of createdTenantIds) await db.execute(sql`delete from tenants where id = ${id}`);
  for (const id of createdUserIds) await db.execute(sql`delete from "user" where id = ${id}`);
  await import("@chaty/db").then((m) => m.closePools());
});

describe("connect stores credentials encrypted + masked", () => {
  it("WooCommerce: consumer secret never hits the column and is masked in the list", async () => {
    const SECRET = "cs_SUPERSECRETvalue0000";
    const { id, platform } = await connectCatalog(tenantId, {
      platform: "woocommerce",
      storeUrl: "https://shop.example.com/",
      consumerKey: "ck_1234567890abcdef",
      consumerSecret: SECRET,
    });
    expect(platform).toBe("woocommerce");

    const blob = await rawCredentials(tenantId, id);
    expect(isEncryptedCredential(blob)).toBe(true);
    expect(blob).not.toContain(SECRET);
    expect(decryptCredential<{ consumerSecret: string }>(blob).consumerSecret).toBe(SECRET);

    const items = await listCatalogConnections(tenantId);
    const woo = items.find((c) => c.id === id)!;
    expect(woo.status).toBe("active");
    expect(woo.lastSyncAt).toBeNull();
    expect(woo.credentialHint.storeUrl).toBe("https://shop.example.com");
    expect(woo.credentialHint.consumerKey).toBe("ck_123…"); // masked prefix, not the full key
    expect(JSON.stringify(woo)).not.toContain(SECRET); // the secret never reaches the client shape
    expect(woo).not.toHaveProperty("credentials");
  });

  it("Shopify: hint carries only the shop domain, no access token", async () => {
    const TOKEN = "shpat_SECRETtoken999";
    const { id } = await connectCatalog(tenantId, {
      platform: "shopify",
      shop: "My-Store.myshopify.com/",
      accessToken: TOKEN,
    });
    const items = await listCatalogConnections(tenantId);
    const shop = items.find((c) => c.id === id)!;
    expect(shop.credentialHint.shop).toBe("my-store.myshopify.com"); // normalized
    expect(JSON.stringify(shop)).not.toContain(TOKEN);
  });
});

describe("one store per platform", () => {
  it("reconnecting the same platform updates the single row in place", async () => {
    const first = await connectCatalog(tenantId, {
      platform: "cscart",
      storeUrl: "https://cscart.example.com",
      adminEmail: "admin@example.com",
      apiKey: "key-one",
    });
    const second = await connectCatalog(tenantId, {
      platform: "cscart",
      storeUrl: "https://cscart.example.com",
      adminEmail: "admin@example.com",
      apiKey: "key-two",
    });
    expect(second.id).toBe(first.id); // same row — the unique (tenant, platform) held

    const items = await listCatalogConnections(tenantId);
    expect(items.filter((c) => c.platform === "cscart")).toHaveLength(1);
  });
});

describe("Sync now (enqueue)", () => {
  it("enqueues a manual job for an owned connection", async () => {
    const { id } = await connectCatalog(tenantId, {
      platform: "woocommerce",
      storeUrl: "https://shop.example.com",
      consumerKey: "ck_enqueue",
      consumerSecret: "cs_enqueue",
    });
    const calls: unknown[] = [];
    const send: SendSyncJob = async (p) => {
      calls.push(p);
      return "job-123";
    };
    const res = await enqueueCatalogSync(tenantId, id, send);
    expect(res).toMatchObject({ ok: true, jobId: "job-123", platform: "woocommerce" });
    expect(calls).toEqual([
      { tenantId, connectionId: id, platform: "woocommerce", trigger: "manual" },
    ]);
  });

  it("keys the manual job with a per-connection singletonKey so it coalesces (§11.2 anti-race)", async () => {
    const { id } = await connectCatalog(tenantId, {
      platform: "woocommerce",
      storeUrl: "https://coalesce.example.com",
      consumerKey: "ck_coalesce",
      consumerSecret: "cs_coalesce",
    });
    const optionsSeen: Array<{ singletonKey?: string } | undefined> = [];
    const send: SendSyncJob = async (_p, options) => {
      optionsSeen.push(options);
      return "job-singleton";
    };
    const res = await enqueueCatalogSync(tenantId, id, send);
    expect(res).toMatchObject({ ok: true, jobId: "job-singleton" });
    // The connection id IS the singletonKey → pg-boss dedupes a still-queued
    // nightly/manual sync for the same connection instead of racing it.
    expect(optionsSeen).toEqual([{ singletonKey: id }]);
  });

  it("a foreign/missing connection is not_found and never enqueues", async () => {
    const { id } = await connectCatalog(tenantId, {
      platform: "shopify",
      shop: "owned.myshopify.com",
      accessToken: "shpat_owned",
    });
    const other = await createTenant(await createUser());
    const calls: unknown[] = [];
    const send: SendSyncJob = async (p) => {
      calls.push(p);
      return "should-not-run";
    };
    expect(await enqueueCatalogSync(other, id, send)).toEqual({ ok: false, error: "not_found" });
    expect(await enqueueCatalogSync(tenantId, crypto.randomUUID(), send)).toEqual({
      ok: false,
      error: "not_found",
    });
    expect(await enqueueCatalogSync(tenantId, "not-a-uuid", send)).toEqual({
      ok: false,
      error: "not_found",
    });
    expect(calls).toHaveLength(0);
  });
});

describe("tenant isolation + disconnect", () => {
  it("a foreign connection is invisible and cannot be disconnected", async () => {
    const { id } = await connectCatalog(tenantId, {
      platform: "woocommerce",
      storeUrl: "https://iso.example.com",
      consumerKey: "ck_iso",
      consumerSecret: "cs_iso",
    });
    const other = await createTenant(await createUser());
    const foreign = await listCatalogConnections(other);
    expect(foreign.every((c) => c.id !== id)).toBe(true);
    expect(await disconnectCatalog(other, id)).toBe(false);

    // owner can disconnect; it is then gone; junk id → false
    expect(await disconnectCatalog(tenantId, id)).toBe(true);
    const after = await listCatalogConnections(tenantId);
    expect(after.every((c) => c.id !== id)).toBe(true);
    expect(await disconnectCatalog(tenantId, "not-a-uuid")).toBe(false);
  });
});
