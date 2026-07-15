/**
 * v1.3 §8 schema/constraint regressions — the partial-unique belts and CHECKs
 * that drizzle DDL alone could silently get wrong:
 *   1. duplicate ROOT slug rejected (categories_slug_root_idx, parent_id NULL);
 *   2. duplicate SIBLING slug rejected (categories_slug_child_idx);
 *   3. same slug under DIFFERENT parents is allowed (proves the split-index design);
 *   4. second is_primary row rejected (product_categories_one_primary);
 *   5. qty-1 price tier ACCEPTED (CHECK min_qty >= 1 — CS-Cart emits them);
 *      min_qty 0 rejected;
 *   6. self-relation rejected (product_relations_no_self CHECK);
 *   7. orders.adjustments defaults to [] and conversations.detected_locale to NULL.
 */
import { afterAll, describe, expect, it } from "vitest";
import { adminPool, closeHelperPools, pgErrorCode } from "./helpers.js";
import { TENANT_A } from "./fixtures.js";

const T = TENANT_A;

afterAll(async () => {
  // Leave NO root categories behind for later suites regardless of vitest file
  // order (§8 fixture-collision guard vs Task 2's by-name backfill join).
  await adminPool().query(
    `delete from price_tiers where tenant_id = $1 and unit_price in ('8.00', '9.00')`,
    [T.tenantId],
  );
  await adminPool().query(
    `delete from product_categories where tenant_id = $1 and product_id = $2`,
    [T.tenantId, T.productId],
  );
  await adminPool().query(
    `delete from categories where tenant_id = $1 and slug like 'schema-%'`,
    [T.tenantId],
  );
  await closeHelperPools();
});

async function insertCategory(
  name: string,
  slug: string,
  parentId: string | null,
): Promise<string> {
  const res = await adminPool().query<{ id: string }>(
    `insert into categories (tenant_id, name, slug, parent_id)
     values ($1, $2, $3, $4) returning id`,
    [T.tenantId, name, slug, parentId],
  );
  return res.rows[0]!.id;
}

describe("v1.3 catalog-parity schema belts", () => {
  it("duplicate root slug → 23505; same slug under different parents is fine", async () => {
    const root = await insertCategory("Schema Shoes", "schema-shoes", null);
    await expect(
      insertCategory("Schema Shoes 2", "schema-shoes", null),
    ).rejects.toSatisfy((e) => pgErrorCode(e) === "23505");

    // Two different parents may each own a 'kids' child…
    const other = await insertCategory("Bags", "schema-bags", null);
    await insertCategory("Kids", "schema-kids", root);
    await insertCategory("Kids", "schema-kids", other);
    // …but the SAME parent may not own two.
    await expect(
      insertCategory("Kids dup", "schema-kids", root),
    ).rejects.toSatisfy((e) => pgErrorCode(e) === "23505");
  });

  it("at most one is_primary link per product (partial unique)", async () => {
    const cat1 = await insertCategory("Primary A", "schema-primary-a", null);
    const cat2 = await insertCategory("Primary B", "schema-primary-b", null);
    await adminPool().query(
      `insert into product_categories (tenant_id, product_id, category_id, is_primary)
       values ($1, $2, $3, true)`,
      [T.tenantId, T.productId, cat1],
    );
    await expect(
      adminPool().query(
        `insert into product_categories (tenant_id, product_id, category_id, is_primary)
         values ($1, $2, $3, true)`,
        [T.tenantId, T.productId, cat2],
      ),
    ).rejects.toSatisfy((e) => pgErrorCode(e) === "23505");
    // A second NON-primary link is fine.
    await adminPool().query(
      `insert into product_categories (tenant_id, product_id, category_id, is_primary)
       values ($1, $2, $3, false)`,
      [T.tenantId, T.productId, cat2],
    );
  });

  it("qty-1 tier accepted; min_qty 0 rejected by CHECK", async () => {
    await adminPool().query(
      `insert into price_tiers (tenant_id, variant_id, min_qty, unit_price, currency)
       values ($1, $2, 1, '8.00', $3)`,
      [T.tenantId, T.variantId, T.currency],
    );
    await expect(
      adminPool().query(
        `insert into price_tiers (tenant_id, variant_id, min_qty, unit_price, currency)
         values ($1, $2, 0, '8.00', $3)`,
        [T.tenantId, T.variantId, T.currency],
      ),
    ).rejects.toSatisfy((e) => pgErrorCode(e) === "23514");
  });

  it("self-relation rejected by CHECK", async () => {
    await expect(
      adminPool().query(
        `insert into product_relations (tenant_id, product_id, related_product_id, relation)
         values ($1, $2, $2, 'related')`,
        [T.tenantId, T.productId],
      ),
    ).rejects.toSatisfy((e) => pgErrorCode(e) === "23514");
  });

  it("orders.adjustments defaults to []; conversations.detected_locale defaults NULL", async () => {
    const order = await adminPool().query<{ adjustments: unknown; coupon_code: string | null }>(
      `insert into orders (tenant_id, items, total, currency)
       values ($1, '[]', '0.00', $2) returning adjustments, coupon_code`,
      [T.tenantId, T.currency],
    );
    expect(order.rows[0]!.adjustments).toEqual([]);
    expect(order.rows[0]!.coupon_code).toBeNull();
    const conv = await adminPool().query<{ detected_locale: string | null }>(
      `insert into conversations (tenant_id) values ($1) returning detected_locale`,
      [T.tenantId],
    );
    expect(conv.rows[0]!.detected_locale).toBeNull();
  });
});
