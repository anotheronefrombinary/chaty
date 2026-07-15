/**
 * DB-backed category-service tests — run against a throwaway tenant per suite
 * (DATABASE_URL from /var/chaty/.env, RLS-bound chaty_app role); the tenant is
 * removed in afterAll via the tenants FK cascade. Same pattern as
 * products/service.test.ts.
 */
import { closePools, getAppDb, tenants, withTenant } from "@chaty/db";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createProduct } from "../products/service";
import { drizzleOperators } from "../products/operators";
import {
  createCategory,
  deleteCategory,
  listCategoryTree,
  MAX_CATEGORY_DEPTH,
  resolveCategoryFilter,
  slugifyCatalogName,
  updateCategory,
} from "./categories";

const db = getAppDb();

/** Copy of the throwaway-tenant helper products/service.test.ts uses inline:
 * creates a tenant row with settings.currency and returns its id. */
async function makeTenant(): Promise<string> {
  const suffix = randomUUID();
  const rows = await db
    .insert(tenants)
    .values({
      name: "Taxonomy Test Shop",
      slug: `taxonomy-test-${suffix}`,
      publicKey: `pk_test_taxonomy_${suffix}`,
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

describe("slugifyCatalogName", () => {
  it("lowercases, hyphenates, trims; non-latin falls back deterministically", () => {
    expect(slugifyCatalogName("Kids  Shoes!")).toBe("kids-shoes");
    expect(slugifyCatalogName("ქართული")).toBe("category");
    expect(slugifyCatalogName("ქართული", "brand")).toBe("brand");
  });
});

describe("create/rename with slug suffixing", () => {
  it("same-name siblings get -2/-3 suffixes, never an error", async () => {
    const a = await createCategory(tenantId, { name: "Sale!" });
    const b = await createCategory(tenantId, { name: "sale" });
    const c = await createCategory(tenantId, { name: "SALE " });
    expect(a.slug).toBe("sale");
    expect(b.slug).toBe("sale-2");
    expect(c.slug).toBe("sale-3");
  });

  it("depth cap: a chain of 6 is fine, the 7th is rejected 422", async () => {
    let parent: string | null = null;
    for (let depth = 1; depth <= MAX_CATEGORY_DEPTH; depth++) {
      const cat = await createCategory(tenantId, {
        name: `Depth ${depth}`,
        parentId: parent,
      });
      parent = cat.id;
    }
    await expect(
      createCategory(tenantId, { name: "Depth 7", parentId: parent }),
    ).rejects.toMatchObject({ code: "unprocessable" });
  });

  it("reparenting under a descendant (cycle) is rejected 422", async () => {
    const top = await createCategory(tenantId, { name: "Cycle Top" });
    const mid = await createCategory(tenantId, { name: "Cycle Mid", parentId: top.id });
    await expect(
      updateCategory(tenantId, top.id, { parentId: mid.id }),
    ).rejects.toMatchObject({ code: "unprocessable" });
    // Self-parent is the degenerate cycle.
    await expect(
      updateCategory(tenantId, top.id, { parentId: top.id }),
    ).rejects.toMatchObject({ code: "unprocessable" });
  });
});

describe("resolveCategoryFilter (§4 shared helper)", () => {
  it("matches name, slug, and 'Parent > Child' paths; includes descendants", async () => {
    const kids = await createCategory(tenantId, { name: "Kids" });
    const shoes = await createCategory(tenantId, { name: "Shoes", parentId: kids.id });
    const boots = await createCategory(tenantId, { name: "Boots", parentId: shoes.id });

    const byName = await resolveCategoryFilter(tenantId, "kids");
    expect(new Set(byName)).toEqual(new Set([kids.id, shoes.id, boots.id]));

    const byPath = await resolveCategoryFilter(tenantId, "Kids > Shoes");
    expect(new Set(byPath)).toEqual(new Set([shoes.id, boots.id]));

    expect(await resolveCategoryFilter(tenantId, "no-such-cat")).toEqual([]);
  });

  it("a bare category id short-circuits to that id + descendants; an unknown uuid → []", async () => {
    const parent = await createCategory(tenantId, { name: "IdFilter Parent" });
    const child = await createCategory(tenantId, { name: "IdFilter Child", parentId: parent.id });

    const byId = await resolveCategoryFilter(tenantId, parent.id);
    expect(new Set(byId)).toEqual(new Set([parent.id, child.id]));

    // A valid uuid that isn't a category in this tenant resolves to no match.
    expect(await resolveCategoryFilter(tenantId, randomUUID())).toEqual([]);
  });
});

describe("deleteCategory (§1 delete semantics)", () => {
  it("reparents children (slug-suffix on collision), re-elects a deterministic primary, refreshes products.category, deactivates emptied promotions", async () => {
    const root = await createCategory(tenantId, { name: "Del Root" });
    const child = await createCategory(tenantId, { name: "Del Child", parentId: root.id });
    // A root sibling already named like the child forces the suffix path on reparent.
    const clash = await createCategory(tenantId, { name: "Del Child" });
    expect(clash.slug).toBe("del-child"); // child's slug under root is also 'del-child'

    const survivorCat = await createCategory(tenantId, { name: "Survivor", position: 5 });
    const product = await createProduct(tenantId, {
      name: "Delete-semantics product",
      variants: [{ price: "10.00" }],
    });
    // Link: root is primary, survivor secondary (service API lands in Task 6 —
    // here link directly inside withTenant, the same statements the service will use).
    await withTenant(tenantId, async (tx) => {
      await tx.execute(
        `insert into product_categories (tenant_id, product_id, category_id, is_primary)
         values ('${tenantId}', '${product.id}', '${root.id}', true),
                ('${tenantId}', '${product.id}', '${survivorCat.id}', false)`,
      );
      await tx.execute(
        `insert into promotions (tenant_id, name, type, config, applies_to)
         values ('${tenantId}', 'Emptied promo', 'percent_off', '{"percent":10}',
                 '{"scope":"categories","ids":["${root.id}"]}')`,
      );
    });

    const result = await deleteCategory(tenantId, root.id);
    expect(result).toMatchObject({ reparented: 1, promotionsDeactivated: 1 });

    const tree = await listCategoryTree(tenantId);
    const flat = JSON.stringify(tree);
    expect(flat).not.toContain(root.id);
    // Child became a ROOT with a suffixed slug (clash already held 'del-child').
    const reparented = tree.find((n) => n.id === child.id);
    expect(reparented).toBeDefined();
    expect(reparented!.slug).toBe("del-child-2");

    // Survivor promoted to primary; denorm refreshed to the survivor's name.
    await withTenant(tenantId, async (tx) => {
      const links = await tx.execute(
        `select category_id, is_primary from product_categories where product_id = '${product.id}'`,
      );
      expect(links.rows).toEqual([
        { category_id: survivorCat.id, is_primary: true },
      ]);
      const prod = await tx.execute(
        `select category from products where id = '${product.id}'`,
      );
      expect(prod.rows[0]).toEqual({ category: "Survivor" });
      const promo = await tx.execute(
        `select active, applies_to from promotions where name = 'Emptied promo'`,
      );
      expect(promo.rows[0]).toMatchObject({ active: false });
    });
  });
});
