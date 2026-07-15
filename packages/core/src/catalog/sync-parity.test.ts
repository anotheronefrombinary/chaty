/**
 * DB-backed v1.3 §3 sync-expansion tests. Drives syncCatalog against the
 * MockCatalogAdapter (same throwaway-tenant + encrypted-connection harness as
 * sync.test.ts) and asserts the new phases: category tree upsert (topological +
 * clamp + cycle + slug suffix), path-ordered links, brand/tag/image/tier
 * resolution, sale windows, grouped/external product rules, the relations
 * second pass with run-tag sweep + manual-shadow protection, and the
 * categories/brands NEVER-swept contract.
 *
 * Requires the fake-embeddings belt (createProduct syncs a pointer chunk):
 * EMBEDDINGS_PROVIDER=fake ALLOW_FAKE_EMBEDDINGS=1. Run against chaty_test.
 */
import { catalogConnections, closePools, getAppDb, tenants, withTenant } from "@chaty/db";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { encryptCredential } from "../crypto/credential";
import { drizzleOperators } from "../products/operators";
import { CatalogAdapterRegistry } from "./registry";
import { MockCatalogAdapter } from "./mock-adapter";
import { syncCatalog } from "./sync";
import type { NormalizedCategoryNode, NormalizedProduct } from "./types";

const db = getAppDb();
const createdTenantIds: string[] = [];
const AT = () => new Date("2026-07-10T10:00:00Z");
const AT2 = () => new Date("2026-07-10T11:00:00Z");

async function makeTenant(): Promise<string> {
  const suffix = randomUUID();
  const [row] = await db
    .insert(tenants)
    .values({
      name: "Catalog Parity Test",
      slug: `cat-par-${suffix}`,
      publicKey: `pk_test_par_${suffix}`,
      settings: { currency: "usd" }, // tenant default ≠ the store's EUR
    })
    .returning({ id: tenants.id });
  createdTenantIds.push(row!.id);
  return row!.id;
}

async function makeConnection(tenantId: string): Promise<string> {
  return withTenant(tenantId, async (tx) => {
    const [row] = await tx
      .insert(catalogConnections)
      .values({
        tenantId,
        platform: "woocommerce",
        credentials: encryptCredential({ consumerKey: "ck_x", consumerSecret: "cs_y" }),
      })
      .returning({ id: catalogConnections.id });
    return row!.id;
  });
}

// --- query helpers -------------------------------------------------------

async function rawRows<T = Record<string, unknown>>(
  tenantId: string,
  q: ReturnType<typeof sql>,
): Promise<T[]> {
  return withTenant(tenantId, async (tx) => (await tx.execute(q)).rows as T[]);
}

const getCategories = (tenantId: string) =>
  rawRows<{ id: string; name: string; slug: string; parentId: string | null; source: string; externalId: string | null }>(
    tenantId,
    sql`select id::text as id, name, slug, parent_id::text as "parentId", source, external_id as "externalId"
        from categories where tenant_id = ${tenantId} order by slug`,
  );

interface ProductRow {
  id: string;
  productType: string;
  active: boolean;
  brandId: string | null;
  brand: string | null;
  category: string | null;
  currency: string;
}

const getProductOrNull = (tenantId: string, externalId: string): Promise<ProductRow | null> =>
  rawRows<ProductRow>(
    tenantId,
    sql`select id::text as id, product_type as "productType", active, brand_id::text as "brandId",
             brand, category, currency
        from products where tenant_id = ${tenantId} and source = 'woocommerce' and external_id = ${externalId}`,
  ).then((r) => r[0] ?? null);

const getProduct = async (tenantId: string, externalId: string): Promise<ProductRow> => {
  const p = await getProductOrNull(tenantId, externalId);
  if (!p) throw new Error(`product ${externalId} not found`);
  return p;
};

const getVariants = (tenantId: string, productId: string) =>
  rawRows<{ id: string; externalId: string | null; price: string; salePrice: string | null; currency: string }>(
    tenantId,
    sql`select id::text as id, external_id as "externalId", price, sale_price as "salePrice", currency
        from product_variants where tenant_id = ${tenantId} and product_id = ${productId} order by price`,
  );

const getLinks = (tenantId: string, productId: string) =>
  rawRows<{ categoryId: string; isPrimary: boolean }>(
    tenantId,
    sql`select category_id::text as "categoryId", is_primary as "isPrimary"
        from product_categories where tenant_id = ${tenantId} and product_id = ${productId}`,
  );

const getTagCount = (tenantId: string, productId: string) =>
  rawRows<{ n: number }>(
    tenantId,
    sql`select count(*)::int as n from product_tag_links where tenant_id = ${tenantId} and product_id = ${productId}`,
  ).then((r) => r[0]!.n);

const getBrands = (tenantId: string) =>
  rawRows<{ id: string; name: string }>(tenantId, sql`select id::text as id, name from brands where tenant_id = ${tenantId}`);

const getImages = (tenantId: string, productId: string) =>
  rawRows<{ url: string; position: number; variantId: string | null }>(
    tenantId,
    sql`select url, position, variant_id::text as "variantId"
        from product_images where tenant_id = ${tenantId} and product_id = ${productId} order by position`,
  );

const getTiers = (tenantId: string, variantId: string) =>
  rawRows<{ minQty: number; unitPrice: string; currency: string }>(
    tenantId,
    sql`select min_qty as "minQty", unit_price as "unitPrice", currency
        from price_tiers where tenant_id = ${tenantId} and variant_id = ${variantId}`,
  );

const getRelations = (tenantId: string) =>
  rawRows<{ productId: string; relatedProductId: string; relation: string; source: string; syncRunId: string | null }>(
    tenantId,
    sql`select product_id::text as "productId", related_product_id::text as "relatedProductId",
             relation, source, sync_run_id::text as "syncRunId"
        from product_relations where tenant_id = ${tenantId}`,
  );

// --- feed builders -------------------------------------------------------

function simple(externalId: string, name: string, price: string, extra: Partial<NormalizedProduct> = {}): NormalizedProduct {
  return {
    externalId,
    name,
    productType: "simple",
    currency: "EUR",
    variants: [{ externalId: `${externalId}-v`, price, stockStatus: "in_stock", stockQty: 5 }],
    ...extra,
  };
}

function registryWith(adapter: MockCatalogAdapter): CatalogAdapterRegistry {
  const r = new CatalogAdapterRegistry();
  r.register(adapter);
  return r;
}

afterAll(async () => {
  if (createdTenantIds.length > 0) {
    const { inArray } = drizzleOperators();
    await db.delete(tenants).where(inArray(tenants.id, createdTenantIds));
  }
  await closePools();
});

// =========================================================================
// 1. Category tree: lands, clamps, breaks cycles, suffixes slugs — all warnings.
// =========================================================================
describe("§3 category tree upsert", () => {
  it("lands parent/child, clamps depth>6, breaks cycles, suffixes slug collisions — never an upsertError", async () => {
    const tenantId = await makeTenant();
    const connId = await makeConnection(tenantId);

    // Pre-seed a MANUAL root "Electronics" so the synced one must suffix.
    await withTenant(tenantId, async (tx) => {
      await tx.execute(sql`
        insert into categories (tenant_id, name, slug, source) values (${tenantId}, 'Electronics', 'electronics', 'manual')`);
    });

    const nodes: NormalizedCategoryNode[] = [
      { externalId: "c-elec", name: "Electronics", position: 0 },
      { externalId: "c-phones", name: "Phones", parentExternalId: "c-elec", position: 0 },
      { externalId: "c-phones2", name: "Phones", parentExternalId: "c-elec", position: 1 },
      // depth-7 chain d1..d7
      ...Array.from({ length: 7 }, (_, i) => ({
        externalId: `d${i + 1}`,
        name: `D${i + 1}`,
        ...(i === 0 ? {} : { parentExternalId: `d${i}` }),
      })),
      // cycle x1<->x2
      { externalId: "x1", name: "X1", parentExternalId: "x2" },
      { externalId: "x2", name: "X2", parentExternalId: "x1" },
    ];

    const adapter = new MockCatalogAdapter({ platform: "woocommerce", categories: nodes, products: [simple("P-1", "Anchor", "9.99")] });
    const res = await syncCatalog(tenantId, connId, { registry: registryWith(adapter), now: AT });

    expect(res.status).toBe("synced"); // anomalies are WARNINGS, not errors
    expect(res.warnings.length).toBeGreaterThan(0);

    const cats = await getCategories(tenantId);
    const byExt = new Map(cats.filter((c) => c.externalId).map((c) => [c.externalId!, c]));

    // parent/child landed with source=platform + externalId
    const elec = byExt.get("c-elec")!;
    expect(elec.source).toBe("woocommerce");
    expect(elec.slug).toBe("electronics-2"); // suffixed past the manual root
    const phones = byExt.get("c-phones")!;
    expect(phones.parentId).toBe(elec.id);
    expect(phones.slug).toBe("phones");
    expect(byExt.get("c-phones2")!.slug).toBe("phones-2"); // same-parent collision

    // depth-7 chain clamped: d7 reparented to a depth-5 ancestor (d5), so it sits at depth 6.
    expect(byExt.get("d7")!.parentId).toBe(byExt.get("d5")!.id);

    // cycle broken: exactly one of x1/x2 became a root.
    const roots = ["x1", "x2"].filter((e) => byExt.get(e)!.parentId === null);
    expect(roots).toHaveLength(1);
  });
});

// =========================================================================
// 2. Product taxonomy/media/tier/sale resolution.
// =========================================================================
describe("§3 product enrichment", () => {
  it("links categories path-ordered, matches brand/tags, resolves variant image, stamps tiers in store currency, keeps regular base under a sale window", async () => {
    const tenantId = await makeTenant();
    const connId = await makeConnection(tenantId);

    const nodes: NormalizedCategoryNode[] = [
      { externalId: "c-elec", name: "Electronics" },
      { externalId: "c-phones", name: "Phones", parentExternalId: "c-elec" },
    ];
    const product: NormalizedProduct = {
      externalId: "P-1",
      name: "Phone",
      productType: "simple",
      currency: "EUR",
      categories: [
        { name: "Phones", externalId: "c-phones" }, // [0] leaf → primary
        { name: "Electronics", externalId: "c-elec" },
      ],
      brandRef: { name: "Acme" },
      tags: ["new", "featured"],
      images: [
        { url: "https://ex.test/p-main.jpg", position: 0 },
        { url: "https://ex.test/p-var.jpg", position: 1, variantExternalId: "v-1" },
      ],
      variants: [
        {
          externalId: "v-1",
          price: "20.00",
          salePrice: "15.00",
          saleStartsAt: new Date("2026-01-01T00:00:00Z"),
          saleEndsAt: new Date("2027-01-01T00:00:00Z"),
          tiers: [{ minQty: 5, unitPrice: "18.00" }],
        },
      ],
    };
    const adapter = new MockCatalogAdapter({ platform: "woocommerce", categories: nodes, products: [product] });
    const res = await syncCatalog(tenantId, connId, { registry: registryWith(adapter), now: AT });
    expect(res.status).toBe("synced");

    const p = await getProduct(tenantId, "P-1");
    const cats = await getCategories(tenantId);
    const phonesId = cats.find((c) => c.externalId === "c-phones")!.id;
    const elecId = cats.find((c) => c.externalId === "c-elec")!.id;

    const links = await getLinks(tenantId, p.id);
    expect(links).toHaveLength(2);
    expect(links.find((l) => l.isPrimary)!.categoryId).toBe(phonesId); // leaf primary
    expect(links.map((l) => l.categoryId).sort()).toEqual([phonesId, elecId].sort());
    expect(p.category).toBe("Phones"); // denorm = primary name

    const brands = await getBrands(tenantId);
    expect(brands.map((b) => b.name)).toContain("Acme");
    expect(p.brandId).toBe(brands.find((b) => b.name === "Acme")!.id);
    expect(p.brand).toBe("Acme");

    expect(await getTagCount(tenantId, p.id)).toBe(2);

    const variants = await getVariants(tenantId, p.id);
    const v1 = variants.find((v) => v.externalId === "v-1")!;
    expect(v1.price).toBe("20.00"); // base = REGULAR, never the sale price
    expect(v1.salePrice).toBe("15.00");

    const images = await getImages(tenantId, p.id);
    expect(images).toHaveLength(2);
    expect(images.find((i) => i.position === 1)!.variantId).toBe(v1.id); // variant image resolved

    const tiers = await getTiers(tenantId, v1.id);
    expect(tiers).toHaveLength(1);
    expect(tiers[0]!.minQty).toBe(5);
    expect(tiers[0]!.unitPrice).toBe("18.00");
    expect(tiers[0]!.currency).toBe("EUR"); // STORE currency
  });
});

// =========================================================================
// 3. Grouped parents.
// =========================================================================
describe("§3 grouped parents", () => {
  it("derives min-of-children price, skips a zero-member first appearance, and keeps a synced parent alive when members vanish", async () => {
    const tenantId = await makeTenant();
    const connId = await makeConnection(tenantId);

    const grouped = (children: string[]): NormalizedProduct => ({
      externalId: "G",
      name: "Bundle",
      productType: "simple",
      currency: "EUR",
      variants: [],
      relations: children.map((c) => ({ type: "grouped_child", externalId: c })),
    });
    // A grouped parent whose members never exist → first-appearance skip.
    const ghostGrouped: NormalizedProduct = {
      externalId: "H",
      name: "Empty Bundle",
      productType: "simple",
      currency: "EUR",
      variants: [],
      relations: [{ type: "grouped_child", externalId: "GHOST" }],
    };

    const adapter = new MockCatalogAdapter({
      platform: "woocommerce",
      products: [simple("M1", "Member A", "30.00"), simple("M2", "Member B", "20.00"), grouped(["M1", "M2"]), ghostGrouped],
    });
    const r1 = await syncCatalog(tenantId, connId, { registry: registryWith(adapter), now: AT });
    expect(r1.status).toBe("synced");
    expect(r1.warnings.some((w) => w.includes("H") && w.includes("no resolved members"))).toBe(true);

    let g = await getProduct(tenantId, "G");
    expect(g.productType).toBe("simple");
    let gv = await getVariants(tenantId, g.id);
    expect(gv[0]!.price).toBe("20.00"); // min(30, 20)
    expect(await getProductOrNull(tenantId, "H")).toBeNull(); // zero-member first appearance skipped

    // Run 2: members vanish from the feed; the grouped parent remains present.
    adapter.setProducts([grouped(["M1", "M2"])]);
    const r2 = await syncCatalog(tenantId, connId, { registry: registryWith(adapter), now: AT2, wipeoutMinPrior: 100 });
    expect(r2.status).toBe("synced");
    expect(r2.warnings.some((w) => w.includes("G") && w.includes("unresolvable"))).toBe(true);

    g = await getProduct(tenantId, "G");
    expect(g.active).toBe(true); // still active — stamped seen this run
    gv = await getVariants(tenantId, g.id);
    expect(gv[0]!.price).toBe("20.00"); // prior derived price kept
    expect((await getProduct(tenantId, "M1")).active).toBe(false); // members swept
    expect((await getProduct(tenantId, "M2")).active).toBe(false);
  });
});

// =========================================================================
// 4. External products.
// =========================================================================
describe("§3 external products", () => {
  it("skips a blank-price external with a warning (sweep still runs) and lands a priced external as product_type=external", async () => {
    const tenantId = await makeTenant();
    const connId = await makeConnection(tenantId);

    const priced = (): NormalizedProduct => ({
      externalId: "EX-P",
      name: "Priced External",
      productType: "external",
      currency: "EUR",
      externalUrl: "https://shop.test/buy",
      buttonText: "Buy now",
      variants: [{ externalId: "exp-v", price: "40.00" }],
    });

    const adapter = new MockCatalogAdapter({ platform: "woocommerce", products: [simple("S1", "Keep", "5.00"), simple("S2", "Drop", "6.00")] });
    await syncCatalog(tenantId, connId, { registry: registryWith(adapter), now: AT });

    // Run 2: S2 removed, a blank-price external and a priced external appear.
    const blank: NormalizedProduct = {
      externalId: "EX-B",
      name: "Blank External",
      productType: "external",
      currency: "EUR",
      variants: [{ externalId: "exb-v", price: "" }],
    };
    adapter.setProducts([simple("S1", "Keep", "5.00"), blank, priced()]);
    const res = await syncCatalog(tenantId, connId, { registry: registryWith(adapter), now: AT2 });

    expect(res.status).toBe("synced"); // blank external is a WARNING, not upsert_errors
    expect(res.warnings.some((w) => w.includes("EX-B") && w.includes("no price"))).toBe(true);
    expect(await getProductOrNull(tenantId, "EX-B")).toBeNull();
    expect((await getProduct(tenantId, "S2")).active).toBe(false); // sweep executed
    const exp = await getProduct(tenantId, "EX-P");
    expect(exp.productType).toBe("external");
  });
});

// =========================================================================
// 5. Relations second pass + run-tag sweep + manual shadow.
// =========================================================================
describe("§3 relations second pass", () => {
  it("drops dangling targets (sweep still runs), deletes run-absent relations, and never touches manual rows", async () => {
    const tenantId = await makeTenant();
    const connId = await makeConnection(tenantId);

    const withRel = (extId: string, name: string, rels: { type: "related"; externalId: string }[]): NormalizedProduct => ({
      ...simple(extId, name, "10.00"),
      relations: rels,
    });

    // Run 1: A→B (resolvable), A→GHOST (dangling).
    const adapter = new MockCatalogAdapter({
      platform: "woocommerce",
      products: [
        withRel("A", "Alpha", [
          { type: "related", externalId: "B" },
          { type: "related", externalId: "GHOST" },
        ]),
        simple("B", "Bravo", "11.00"),
        simple("C", "Charlie", "12.00"),
      ],
    });
    const r1 = await syncCatalog(tenantId, connId, { registry: registryWith(adapter), now: AT });
    expect(r1.status).toBe("synced");
    expect(r1.warnings).toContain("relation target not found: GHOST");
    expect(r1.relationsUpserted).toBe(1);

    const a = await getProduct(tenantId, "A");
    const b = await getProduct(tenantId, "B");
    const c = await getProduct(tenantId, "C");

    // A manual relation A→C that the feed never emits — must survive every sweep.
    await withTenant(tenantId, async (tx) => {
      await tx.execute(sql`
        insert into product_relations (tenant_id, product_id, related_product_id, relation, source)
        values (${tenantId}, ${a.id}, ${c.id}, 'related', 'manual')`);
    });

    let rels = await getRelations(tenantId);
    const ab = rels.find((r) => r.productId === a.id && r.relatedProductId === b.id)!;
    expect(ab.source).toBe("woocommerce");
    expect(ab.syncRunId).not.toBeNull();

    // Run 2: A emits NO relations → the platform A→B row is swept by run tag;
    // the manual A→C row is untouched.
    adapter.setProducts([simple("A", "Alpha", "10.00"), simple("B", "Bravo", "11.00"), simple("C", "Charlie", "12.00")]);
    const r2 = await syncCatalog(tenantId, connId, { registry: registryWith(adapter), now: AT2 });
    expect(r2.status).toBe("synced");
    expect(r2.relationsSwept).toBe(1);

    rels = await getRelations(tenantId);
    expect(rels.find((r) => r.relatedProductId === b.id)).toBeUndefined(); // A→B deleted
    const ac = rels.find((r) => r.relatedProductId === c.id)!;
    expect(ac.source).toBe("manual"); // manual survives
  });

  it("a manual row SHADOWS a platform-emitted pair — the guarded upsert never adopts it", async () => {
    const tenantId = await makeTenant();
    const connId = await makeConnection(tenantId);

    const adapter = new MockCatalogAdapter({ platform: "woocommerce", products: [simple("A", "Alpha", "10.00"), simple("B", "Bravo", "11.00")] });
    await syncCatalog(tenantId, connId, { registry: registryWith(adapter), now: AT });
    const a = await getProduct(tenantId, "A");
    const b = await getProduct(tenantId, "B");

    // Manually curate A→B, then a sync EMITS the same pair.
    await withTenant(tenantId, async (tx) => {
      await tx.execute(sql`
        insert into product_relations (tenant_id, product_id, related_product_id, relation, source)
        values (${tenantId}, ${a.id}, ${b.id}, 'related', 'manual')`);
    });
    adapter.setProducts([
      { ...simple("A", "Alpha", "10.00"), relations: [{ type: "related", externalId: "B" }] },
      simple("B", "Bravo", "11.00"),
    ]);
    await syncCatalog(tenantId, connId, { registry: registryWith(adapter), now: AT2 });

    let rels = await getRelations(tenantId);
    let ab = rels.find((r) => r.productId === a.id && r.relatedProductId === b.id)!;
    expect(ab.source).toBe("manual"); // guarded upsert did NOT adopt the manual row
    expect(ab.syncRunId).toBeNull();

    // A later sync that OMITS the pair still leaves the manual row alone.
    adapter.setProducts([simple("A", "Alpha", "10.00"), simple("B", "Bravo", "11.00")]);
    await syncCatalog(tenantId, connId, { registry: registryWith(adapter), now: () => new Date("2026-07-10T12:00:00Z") });
    rels = await getRelations(tenantId);
    ab = rels.find((r) => r.productId === a.id && r.relatedProductId === b.id)!;
    expect(ab.source).toBe("manual");
  });
});

// =========================================================================
// 6. No-sweep contract for categories & brands.
// =========================================================================
describe("§3 categories/brands are never swept", () => {
  it("a category and brand present in run 1 and absent from run 2 survive with product links intact", async () => {
    const tenantId = await makeTenant();
    const connId = await makeConnection(tenantId);

    const nodes: NormalizedCategoryNode[] = [{ externalId: "c-elec", name: "Electronics" }];
    const enriched: NormalizedProduct = {
      ...simple("P-1", "Phone", "10.00"),
      categories: [{ name: "Electronics", externalId: "c-elec" }],
      brandRef: { name: "Acme" },
    };
    const adapter = new MockCatalogAdapter({ platform: "woocommerce", categories: nodes, products: [enriched] });
    await syncCatalog(tenantId, connId, { registry: registryWith(adapter), now: AT });

    const p = await getProduct(tenantId, "P-1");
    const catId = (await getCategories(tenantId)).find((c) => c.externalId === "c-elec")!.id;
    const brandId = (await getBrands(tenantId)).find((b) => b.name === "Acme")!.id;

    // Run 2: no category feed, product carries no taxonomy refs.
    adapter.setCategories(undefined);
    adapter.setProducts([simple("P-1", "Phone", "10.00")]);
    const res = await syncCatalog(tenantId, connId, { registry: registryWith(adapter), now: AT2 });
    expect(res.status).toBe("synced");

    // Category + brand survive (upsert-only, never swept).
    expect((await getCategories(tenantId)).some((c) => c.id === catId)).toBe(true);
    expect((await getBrands(tenantId)).some((b) => b.id === brandId)).toBe(true);
    // Product links stay intact (unspecified taxonomy is never cleared by sync).
    expect((await getLinks(tenantId, p.id)).map((l) => l.categoryId)).toContain(catId);
    expect((await getProduct(tenantId, "P-1")).brandId).toBe(brandId);
  });
});

// =========================================================================
// 7. Store currency stamping.
// =========================================================================
describe("§3 store currency stamping", () => {
  it("stamps the store currency on products, variants, and tiers even when it differs from the tenant default", async () => {
    const tenantId = await makeTenant();
    const connId = await makeConnection(tenantId);

    const product: NormalizedProduct = {
      ...simple("P-1", "Widget", "9.00"),
      variants: [{ externalId: "v-1", price: "9.00", tiers: [{ minQty: 10, unitPrice: "8.00" }] }],
    };
    const adapter = new MockCatalogAdapter({ platform: "woocommerce", products: [product] });
    const res = await syncCatalog(tenantId, connId, { registry: registryWith(adapter), now: AT });
    expect(res.status).toBe("synced");

    const p = await getProduct(tenantId, "P-1");
    expect(p.currency).toBe("EUR"); // NOT the tenant default usd
    const variants = await getVariants(tenantId, p.id);
    expect(variants[0]!.currency).toBe("EUR");
    const tiers = await getTiers(tenantId, variants[0]!.id);
    expect(tiers[0]!.currency).toBe("EUR");
  });
});
