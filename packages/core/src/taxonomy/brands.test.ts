/**
 * DB-backed brand + product-tag service tests — throwaway tenant per suite
 * (DATABASE_URL from /var/chaty/.env → chaty_test in CI/local, RLS-bound
 * chaty_app role). Same pattern as categories.test.ts / products/service.test.ts.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { closePools, getAppDb, tenants, withTenant } from "@chaty/db";
import { createProduct } from "../products/service";
import { drizzleOperators } from "../products/operators";
import { createBrand, deleteBrand, listBrands, updateBrand } from "./brands";
import { createProductTag, deleteProductTag, listProductTags } from "./tags";

const db = getAppDb();

/** Same throwaway-tenant helper categories.test.ts uses. */
async function makeTenant(): Promise<string> {
  const suffix = randomUUID();
  const rows = await db
    .insert(tenants)
    .values({
      name: "Taxonomy Test Shop",
      slug: `taxonomy-brand-test-${suffix}`,
      publicKey: `pk_test_taxonomy_brand_${suffix}`,
      settings: { currency: "usd" },
    })
    .returning({ id: tenants.id });
  return rows[0]!.id;
}

let tenantId = "";
beforeAll(async () => {
  tenantId = await makeTenant();
});
afterAll(async () => {
  const { inArray } = drizzleOperators(db);
  await db.delete(tenants).where(inArray(tenants.id, [tenantId].filter(Boolean)));
  await closePools();
});

describe("brands", () => {
  it("create is case-insensitively unique; conflict → CoreError conflict", async () => {
    const b = await createBrand(tenantId, { name: "Acme" });
    expect(b.slug).toBe("acme");
    await expect(createBrand(tenantId, { name: "ACME" })).rejects.toMatchObject({
      code: "conflict",
    });
  });

  it("rename rewrites products.brand denorm for every product with that brand_id", async () => {
    const b = await createBrand(tenantId, { name: "Renamer" });
    const p = await createProduct(tenantId, {
      name: "Brand denorm product",
      variants: [{ price: "5.00" }],
    });
    await withTenant(tenantId, (tx) =>
      tx.execute(
        `update products set brand_id = '${b.id}', brand = 'Renamer' where id = '${p.id}'`,
      ),
    );
    await updateBrand(tenantId, b.id, { name: "Renamed Co" });
    await withTenant(tenantId, async (tx) => {
      const row = await tx.execute(`select brand from products where id = '${p.id}'`);
      expect(row.rows[0]).toEqual({ brand: "Renamed Co" });
    });
  });

  it("delete clears brand_id (SET NULL) + denorm, strips promo applies_to, deactivates emptied promos", async () => {
    const b = await createBrand(tenantId, { name: "Doomed" });
    const p = await createProduct(tenantId, {
      name: "Doomed-brand product",
      variants: [{ price: "5.00" }],
    });
    await withTenant(tenantId, async (tx) => {
      await tx.execute(
        `update products set brand_id = '${b.id}', brand = 'Doomed' where id = '${p.id}'`,
      );
      await tx.execute(
        `insert into promotions (tenant_id, name, type, config, applies_to)
         values ('${tenantId}', 'Brand promo', 'percent_off', '{"percent":15}',
                 '{"scope":"brands","ids":["${b.id}"]}')`,
      );
    });
    const res = await deleteBrand(tenantId, b.id);
    expect(res).toMatchObject({ productsCleared: 1, promotionsDeactivated: 1 });
    await withTenant(tenantId, async (tx) => {
      const row = await tx.execute(
        `select brand, brand_id from products where id = '${p.id}'`,
      );
      expect(row.rows[0]).toEqual({ brand: null, brand_id: null });
    });
    expect((await listBrands(tenantId)).map((x) => x.id)).not.toContain(b.id);
  });
});

describe("product tags", () => {
  it("create/list/delete; names unique case-insensitively", async () => {
    const t = await createProductTag(tenantId, { name: "Summer" });
    await expect(createProductTag(tenantId, { name: "summer" })).rejects.toMatchObject({
      code: "conflict",
    });
    expect((await listProductTags(tenantId)).map((x) => x.id)).toContain(t.id);
    await deleteProductTag(tenantId, t.id);
    expect((await listProductTags(tenantId)).map((x) => x.id)).not.toContain(t.id);
  });
});
