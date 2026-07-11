/**
 * TENANT_TOOL_DESC sync-time cache (SPEC §4/§17.2). DB-backed against the local
 * Postgres with throwaway tenants (cleaned via the tenants FK cascade).
 *
 * Regression targets (would FAIL on the pre-audit code):
 *  - the tool-desc line was recomputed with a FULL active-catalog scan
 *    (paginating listProducts incl. all variants) on EVERY customer message; the
 *    reserved sync-time cache was never wired. Now it is computed at catalog change
 *    and PERSISTED to tenants.settings.tool_desc so the request path reads it.
 *  - computeToolDescParts fetched variants it never used; it is now a
 *    products-only projection.
 */
import { createProduct, drizzleOperators } from "@chaty/core";
import { closePools, getAppDb, tenants, withTenant } from "@chaty/db";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { computeToolDesc, refreshTenantToolDesc } from "./tool-desc";

const db = getAppDb();
let tenantId: string;

/** Read tenants.settings.tool_desc for the test tenant (root table; app pool). */
async function cachedToolDesc(): Promise<unknown> {
  const { sql } = drizzleOperators();
  const res = await db.execute<{ tool_desc: unknown }>(
    sql`select settings->>'tool_desc' as tool_desc from tenants where id = ${tenantId}`,
  );
  return (res.rows[0] as { tool_desc: unknown } | undefined)?.tool_desc ?? null;
}

beforeAll(async () => {
  const suffix = randomUUID();
  const [row] = await db
    .insert(tenants)
    .values({
      name: "ToolDesc Cache Shop",
      slug: `tooldesc-cache-${suffix}`,
      publicKey: `pk_test_tooldesc_cache_${suffix}`,
      // A non-tool_desc setting present so the jsonb merge must PRESERVE it.
      settings: { currency: "USD", tone: "friendly" },
    })
    .returning({ id: tenants.id });
  tenantId = row!.id;
});

afterAll(async () => {
  const { inArray } = drizzleOperators(db);
  await db.delete(tenants).where(inArray(tenants.id, [tenantId].filter(Boolean)));
  await closePools();
});

describe("refreshTenantToolDesc — persists the line into tenants.settings.tool_desc", () => {
  it("starts empty, then writes the computed line, preserving other settings keys", async () => {
    // Nothing cached before any catalog change.
    expect(await cachedToolDesc()).toBeNull();

    const desc = await refreshTenantToolDesc(tenantId);
    // Empty catalog → the stable placeholder line.
    expect(desc).toBe("Filterable attributes: none · Options: none · Categories: none");
    expect(await cachedToolDesc()).toBe(desc);

    // The merge is additive: the pre-existing `tone` key must survive.
    const { sql } = drizzleOperators();
    const res = await db.execute<{ tone: string | null }>(
      sql`select settings->>'tone' as tone from tenants where id = ${tenantId}`,
    );
    expect((res.rows[0] as { tone: string | null }).tone).toBe("friendly");
  });
});

describe("product create refreshes the cache to match computeToolDesc (products-only)", () => {
  it("stamps the store's attributes/options/categories after a catalog write", async () => {
    await createProduct(tenantId, {
      name: "Classic Leather Loafer",
      category: "loafers",
      attributes: { material: "Leather", gender: "Men" },
      variants: [{ price: "89.00", stockQty: 5 }],
    });

    const expected = await computeToolDesc(tenantId);
    // createProduct's best-effort refresh persisted exactly the recomputed line.
    expect(await cachedToolDesc()).toBe(expected);
    // And the line reflects THIS store's facets (lowercase attr keys, no _display).
    expect(expected).toContain("Filterable attributes: gender, material");
    expect(expected).toContain("Categories: loafers");
  });
});
