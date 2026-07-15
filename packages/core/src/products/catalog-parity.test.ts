/**
 * v1.3 §1/§2 catalog-parity contract for the products service — status/active
 * dual-write, nested category/tag/image/relation/tier writes + denorms,
 * possible-price bounds, list filters/sort, effective-now variant pricing,
 * external-product shape, and nested-id not_found mapping.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closePools, getAppDb, tenants, withTenant } from "@chaty/db";
import { randomUUID } from "node:crypto";
import { drizzleOperators } from "./operators";
import { createCategory } from "../taxonomy/categories";
import { createBrand } from "../taxonomy/brands";
import { createProductTag } from "../taxonomy/tags";
import {
  createProduct,
  deactivateProduct,
  getProduct,
  listProducts,
  updateProduct,
} from "./service";

const db = getAppDb();

async function makeTenant(): Promise<string> {
  const suffix = randomUUID();
  const rows = await db
    .insert(tenants)
    .values({
      name: "Catalog Parity Test Shop",
      slug: `catalog-parity-test-${suffix}`,
      publicKey: `pk_test_catalog_parity_${suffix}`,
      settings: { currency: "usd" },
    })
    .returning({ id: tenants.id });
  return rows[0]!.id;
}

let tenantId = "";
beforeAll(async () => { tenantId = await makeTenant(); });
afterAll(async () => {
  const { inArray } = drizzleOperators(db);
  await db.delete(tenants).where(inArray(tenants.id, [tenantId].filter(Boolean)));
  await closePools();
});

describe("status/active dual-write (§1 — the ONLY writer test)", () => {
  it("every write path leaves active === (status === 'active')", async () => {
    const p = await createProduct(tenantId, { name: "Dual", variants: [{ price: "1.00" }] });
    expect(p.status).toBe("active");
    expect(p.active).toBe(true);

    const drafted = await updateProduct(tenantId, p.id, { status: "draft" });
    expect(drafted).toMatchObject({ status: "draft", active: false });

    // backcompat: patch.active maps to status
    const reactivated = await updateProduct(tenantId, p.id, { active: true });
    expect(reactivated).toMatchObject({ status: "active", active: true });
    const archivedViaFlag = await updateProduct(tenantId, p.id, { active: false });
    expect(archivedViaFlag).toMatchObject({ status: "archived", active: false });

    const rearmed = await updateProduct(tenantId, p.id, { status: "active" });
    const archived = await deactivateProduct(tenantId, rearmed!.id);
    expect(archived).toMatchObject({ status: "archived", active: false });
  });
});

describe("nested writes + denorms (§1 maintenance events)", () => {
  it("categoryIds[0] becomes primary; products.category tracks the primary name; images position 0 feeds image_url", async () => {
    const catA = await createCategory(tenantId, { name: "Nested A" });
    const catB = await createCategory(tenantId, { name: "Nested B" });
    const brand = await createBrand(tenantId, { name: "NestedBrand" });
    const tag = await createProductTag(tenantId, { name: "nested-tag" });

    const p = await createProduct(tenantId, {
      name: "Nested product",
      brandId: brand.id,
      categoryIds: [catA.id, catB.id],
      tagIds: [tag.id],
      images: [
        { url: "https://img.example/1.jpg", alt: "one" },
        { url: "https://img.example/2.jpg" },
      ],
      variants: [{ price: "10.00", tiers: [{ minQty: 3, unitPrice: "8.00" }] }],
    });
    expect(p.categoryLinks).toEqual([
      { categoryId: catA.id, name: "Nested A", slug: expect.any(String), isPrimary: true },
      { categoryId: catB.id, name: "Nested B", slug: expect.any(String), isPrimary: false },
    ]);
    expect(p.category).toBe("Nested A"); // denorm
    expect(p.brand).toBe("NestedBrand"); // denorm
    expect(p.imageUrl).toBe("https://img.example/1.jpg"); // gallery position 0
    expect(p.tagIds).toEqual([tag.id]);
    // tier currency STAMPED from the variant — input had none
    expect(p.variants[0]!.tiers).toEqual([
      { minQty: 3, unitPrice: "8.00", currency: p.variants[0]!.currency },
    ]);

    // Swap primary: categoryIds[0] changes → denorm follows in the same tx.
    const swapped = await updateProduct(tenantId, p.id, { categoryIds: [catB.id, catA.id] });
    expect(swapped!.category).toBe("Nested B");
    // Image reorder rewrites positions 0..n-1 and refreshes image_url.
    const reordered = await updateProduct(tenantId, p.id, {
      images: [{ url: "https://img.example/2.jpg" }, { url: "https://img.example/1.jpg" }],
    });
    expect(reordered!.imageUrl).toBe("https://img.example/2.jpg");
  });

  it("two parallel primary-category PATCHes → exactly one is_primary survives (§8 concurrency)", async () => {
    const c1 = await createCategory(tenantId, { name: "Race P1" });
    const c2 = await createCategory(tenantId, { name: "Race P2" });
    const p = await createProduct(tenantId, { name: "Race primary", variants: [{ price: "1.00" }] });
    await Promise.allSettled([
      updateProduct(tenantId, p.id, { categoryIds: [c1.id] }),
      updateProduct(tenantId, p.id, { categoryIds: [c2.id] }),
    ]);
    await withTenant(tenantId, async (tx) => {
      const rows = await tx.execute(
        `select count(*)::int as n from product_categories where product_id = '${p.id}' and is_primary`,
      );
      expect(rows.rows[0]).toEqual({ n: 1 });
    });
  });
});

describe("price bounds (§2 semantics) + list filters", () => {
  it("a future-window sale still lowers price_min; maxPrice search mid-window returns the product; ended sale is prefilter-included", async () => {
    const p = await createProduct(tenantId, {
      name: "Bounds product zx1",
      variants: [
        {
          price: "100.00",
          salePrice: "40.00",
          saleStartsAt: new Date("2030-01-01T00:00:00Z"),
        },
      ],
    });
    const row = await getProduct(tenantId, p.id);
    expect(row!.priceMin).toBe("40.00"); // window IGNORED in the bound
    expect(row!.priceMax).toBe("100.00");
    // SQL prefilter uses price_min → maxPrice 50 INCLUDES it (over-inclusion is
    // legal; the belt drops it at display time when not actually ≤ 50 now).
    const hit = await listProducts(tenantId, { search: "Bounds product zx1", maxPrice: 50 });
    expect(hit.items.map((i) => i.id)).toContain(p.id);
  });

  it("status filter + categoryIds EXISTS filter (ANY link) + brandId + sort by name", async () => {
    const cat = await createCategory(tenantId, { name: "Filter cat" });
    const brand = await createBrand(tenantId, { name: "FilterBrand" });
    const inCat = await createProduct(tenantId, {
      name: "AAA filter-in", brandId: brand.id, categoryIds: [cat.id],
      variants: [{ price: "1.00" }],
    });
    await createProduct(tenantId, { name: "ZZZ filter-out", variants: [{ price: "1.00" }] });
    const drafted = await createProduct(tenantId, {
      name: "BBB filter-draft", status: "draft", categoryIds: [cat.id],
      variants: [{ price: "1.00" }],
    });

    const byCat = await listProducts(tenantId, { categoryIds: [cat.id], status: "active" });
    expect(byCat.items.map((i) => i.id)).toEqual([inCat.id]); // draft excluded
    const byBrand = await listProducts(tenantId, { brandId: brand.id });
    expect(byBrand.items.map((i) => i.id)).toEqual([inCat.id]);
    const drafts = await listProducts(tenantId, { status: "draft" });
    expect(drafts.items.map((i) => i.id)).toContain(drafted.id);
    const sorted = await listProducts(tenantId, { sort: "name" });
    const names = sorted.items.map((i) => i.name);
    expect(names.indexOf("AAA filter-in")).toBeLessThan(names.indexOf("ZZZ filter-out"));
  });

  it("stock filter: in_stock vs out_of_stock partition the page (§6/§7)", async () => {
    const inStock = await createProduct(tenantId, {
      name: "Stocked zsk1", variants: [{ price: "1.00", stockQty: 5, stockStatus: "in_stock" }],
    });
    const outStock = await createProduct(tenantId, {
      name: "Sold-out zsk1", variants: [{ price: "1.00", stockQty: 0, stockStatus: "out_of_stock" }],
    });
    const inRes = await listProducts(tenantId, { search: "zsk1", stock: "in_stock" });
    expect(inRes.items.map((i) => i.id)).toEqual([inStock.id]);
    const outRes = await listProducts(tenantId, { search: "zsk1", stock: "out_of_stock" });
    expect(outRes.items.map((i) => i.id)).toEqual([outStock.id]);
  });
});

describe("relations round-trip + effective-now variant pricing (§2/§4 read contract)", () => {
  it("relations serialize with source + related name; a synced row survives a manual replacement", async () => {
    const upsellTarget = await createProduct(tenantId, { name: "Upsell target zr1", variants: [{ price: "5.00" }] });
    const syncedTarget = await createProduct(tenantId, { name: "Synced target zr1", variants: [{ price: "5.00" }] });
    const p = await createProduct(tenantId, { name: "Relating product zr1", variants: [{ price: "10.00" }] });
    // Pre-seed a SYNCED relation directly (the sync path lands in Task 8).
    await withTenant(tenantId, (tx) =>
      tx.execute(
        `insert into product_relations (tenant_id, product_id, related_product_id, relation, source, sync_run_id)
         values ('${tenantId}', '${p.id}', '${syncedTarget.id}', 'related', 'woocommerce', gen_random_uuid())`,
      ),
    );
    const updated = await updateProduct(tenantId, p.id, {
      relations: [{ relatedProductId: upsellTarget.id, relation: "upsell" }],
    });
    const manual = updated!.relations.find((r) => r.relation === "upsell")!;
    expect(manual).toMatchObject({
      relatedProductId: upsellTarget.id,
      relatedProductName: "Upsell target zr1",
      source: "manual",
    });
    // the pre-seeded synced row is NOT wiped by the manual replacement
    expect(
      updated!.relations.some((r) => r.source === "woocommerce" && r.relatedProductId === syncedTarget.id),
    ).toBe(true);
  });

  it("each variant carries effectivePrice + onSale from both getProduct and listProducts", async () => {
    const p = await createProduct(tenantId, {
      name: "Effective price item zx9",
      variants: [{ price: "100.00", salePrice: "40.00" }], // open (active) sale window
    });
    const detail = await getProduct(tenantId, p.id);
    expect(detail!.variants[0]).toMatchObject({ effectivePrice: "40.00", onSale: true });
    const listed = await listProducts(tenantId, { search: "Effective price item zx9" });
    expect(listed.items[0]!.variants[0]).toMatchObject({ effectivePrice: "40.00", onSale: true });
    // a qty-1 tier lowers the effective price too
    const tiered = await createProduct(tenantId, {
      name: "Tiered item zx9",
      variants: [{ price: "100.00", tiers: [{ minQty: 1, unitPrice: "95.00" }] }],
    });
    const tdetail = await getProduct(tenantId, tiered.id);
    expect(tdetail!.variants[0]).toMatchObject({ effectivePrice: "95.00", onSale: true });
  });
});

describe("external product shape + nested-id error mapping (§1/§8)", () => {
  it("external validates like simple; two variants is a validation error", async () => {
    const ext = await createProduct(tenantId, {
      name: "External affiliate zx9",
      productType: "external",
      externalUrl: "https://partner.example/buy",
      variants: [{ price: "9.00" }],
    });
    expect(ext.productType).toBe("external");
    await expect(
      createProduct(tenantId, {
        name: "Bad external two-variant",
        productType: "external",
        variants: [{ price: "9.00" }, { price: "9.00" }],
      }),
    ).rejects.toMatchObject({ code: "validation" });
  });

  it("foreign categoryId/tagId/relatedProductId/image.variantId → not_found, no dangling row written", async () => {
    const foreign = "99999999-0000-4000-8000-000000000099";
    const p = await createProduct(tenantId, { name: "Nested-id guard item zx9", variants: [{ price: "1.00" }] });
    const patches = [
      { categoryIds: [foreign] },
      { tagIds: [foreign] },
      { relations: [{ relatedProductId: foreign, relation: "related" as const }] },
      { images: [{ url: "https://img.example/x.jpg", variantId: foreign }] },
    ];
    for (const patch of patches) {
      await expect(updateProduct(tenantId, p.id, patch)).rejects.toMatchObject({ code: "not_found" });
    }
    const after = await getProduct(tenantId, p.id);
    expect(after!.categoryLinks).toEqual([]);
    expect(after!.tagIds).toEqual([]);
    expect(after!.relations).toEqual([]);
  });
});
