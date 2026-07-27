/**
 * DB-backed service tests — run against the seeded dev database
 * (DATABASE_URL from /var/chaty/.env, RLS-bound chaty_app role) with their
 * own throwaway tenants; everything is removed in afterAll via the tenants
 * FK cascade.
 */
import { closePools, getAppDb, tenants } from "@chaty/db";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CoreError } from "./errors";
import { normalizeAttributes } from "./normalize";
import { drizzleOperators } from "./operators";
import {
  createProduct,
  deactivateProduct,
  getProduct,
  listProducts,
  updateProduct,
} from "./service";

const db = getAppDb();
let tenantId: string;
/** Second tenant: RLS isolation checks + missing-currency config error. */
let otherTenantId: string;

beforeAll(async () => {
  const suffix = randomUUID();
  const rows = await db
    .insert(tenants)
    .values([
      {
        name: "Core Service Test Shop",
        slug: `core-svc-test-${suffix}`,
        publicKey: `pk_test_core_svc_${suffix}`,
        settings: { currency: "usd" }, // lowercase on purpose — must stamp as USD
      },
      {
        name: "Core Service Bare Tenant",
        slug: `core-svc-bare-${suffix}`,
        publicKey: `pk_test_core_bare_${suffix}`,
        settings: {},
      },
    ])
    .returning({ id: tenants.id });
  tenantId = rows[0]!.id;
  otherTenantId = rows[1]!.id;
});

afterAll(async () => {
  const { inArray } = drizzleOperators(db);
  await db
    .delete(tenants)
    .where(inArray(tenants.id, [tenantId, otherTenantId].filter(Boolean)));
  await closePools();
});

describe("createProduct", () => {
  it("simple product gets ONE default '{}' variant in the same transaction", async () => {
    const product = await createProduct(tenantId, {
      name: "Plain Tee",
      variants: [{ price: "25.00" }],
    });
    expect(product.productType).toBe("simple");
    expect(product.variants).toHaveLength(1);
    expect(product.variants[0]!.optionValues).toEqual({});
    expect(product.variants[0]!.price).toBe("25.00");
    expect(product.variants[0]!.stockStatus).toBe("unknown");
    expect(product.active).toBe(true);
    expect(product.source).toBe("manual");
    // price range denormalized from active variants
    expect(product.priceMin).toBe("25.00");
    expect(product.priceMax).toBe("25.00");
  });

  it("stamps currency from tenant settings on product AND variants (uppercased, never a default)", async () => {
    const product = await createProduct(tenantId, {
      name: "Currency Check",
      variants: [{ price: "10.00" }],
    });
    expect(product.currency).toBe("USD");
    expect(product.variants[0]!.currency).toBe("USD");
  });

  it("rejects writes for a tenant without settings.currency (config error, no silent USD)", async () => {
    await expect(
      createProduct(otherTenantId, {
        name: "No Currency",
        variants: [{ price: "5.00" }],
      }),
    ).rejects.toMatchObject({ name: "CoreError", code: "config" });
  });

  it("normalizes attribute keys AND values, keeping _display copies only when casing differs", async () => {
    const product = await createProduct(tenantId, {
      name: "Leather Boot",
      attributes: { " Material ": "Leather", GENDER: "men" },
      variants: [{ price: "99.90" }],
    });
    expect(product.attributes).toEqual({
      material: "leather",
      material_display: "Leather",
      gender: "men", // already lowercase → no display copy
    });
    // empty attribute keys are a client bug — rejected loudly at the boundary
    await expect(
      createProduct(tenantId, {
        name: "Empty Key",
        attributes: { "": "junk" },
        variants: [{ price: "1.00" }],
      }),
    ).rejects.toThrowError();
    // the normalizer itself also drops empties and reserved _display keys
    expect(
      normalizeAttributes({ " ": "x", material_display: "spoofed", Fit: "Slim" }),
    ).toEqual({ fit: "slim", fit_display: "Slim" });
  });

  it("variable product: normalized option_values, price range across active variants", async () => {
    const product = await createProduct(tenantId, {
      name: "Runner Pro",
      productType: "variable",
      options: [{ name: "Size", values: ["S", "M"] }],
      variants: [
        { optionValues: { Size: "S" }, price: "100.00", stockQty: 3 },
        { optionValues: { Size: "M" }, price: "120.00", stockQty: 0 },
      ],
    });
    expect(product.variants).toHaveLength(2);
    const values = product.variants.map((v) => v.optionValues);
    expect(values).toContainEqual({ size: "s" });
    expect(values).toContainEqual({ size: "m" });
    expect(product.priceMin).toBe("100.00");
    expect(product.priceMax).toBe("120.00");
    // stock derived from qty when status not given
    const byPrice = new Map(product.variants.map((v) => [v.price, v]));
    expect(byPrice.get("100.00")!.stockStatus).toBe("in_stock");
    expect(byPrice.get("120.00")!.stockStatus).toBe("out_of_stock");
    // options array keeps display casing
    expect(product.options).toEqual([{ name: "Size", values: ["S", "M"] }]);
  });

  it("rejects a simple product with option values, a variable variant without them, and duplicate combos", async () => {
    await expect(
      createProduct(tenantId, {
        name: "Bad Simple",
        variants: [{ price: "1.00", optionValues: { Size: "M" } }],
      }),
    ).rejects.toThrowError(); // zod

    await expect(
      createProduct(tenantId, {
        name: "Bad Variable",
        productType: "variable",
        options: [{ name: "Size", values: ["S"] }],
        variants: [{ price: "1.00" }],
      }),
    ).rejects.toThrowError(); // zod

    await expect(
      createProduct(tenantId, {
        name: "Dup Combo",
        productType: "variable",
        options: [{ name: "Size", values: ["S"] }],
        variants: [
          { optionValues: { Size: "S" }, price: "1.00" },
          { optionValues: { size: " s " }, price: "2.00" }, // same after normalization
        ],
      }),
    ).rejects.toMatchObject({ name: "CoreError", code: "validation" });
  });

  it("rejects money that is not a plain numeric(12,2) string", async () => {
    for (const price of ["-5.00", "1.234", "10,50", "1e3", ""]) {
      await expect(
        createProduct(tenantId, { name: "Bad Money", variants: [{ price }] }),
      ).rejects.toThrowError();
    }
  });
});

describe("updateProduct — price range recompute on EVERY variant write", () => {
  it("recomputes from active variants only, and replaces the variant set", async () => {
    const product = await createProduct(tenantId, {
      name: "Range Shoe",
      productType: "variable",
      options: [{ name: "Size", values: ["S", "M"] }],
      variants: [
        { optionValues: { Size: "S" }, price: "50.00" },
        { optionValues: { Size: "M" }, price: "80.00" },
      ],
    });
    const originalIds = new Map(
      product.variants.map((v) => [JSON.stringify(v.optionValues), v.id]),
    );

    // Deactivate M (matched by option signature — id must be stable).
    const afterDeactivate = await updateProduct(tenantId, product.id, {
      variants: [
        { optionValues: { Size: "S" }, price: "55.00" },
        { optionValues: { Size: "M" }, price: "80.00", active: false },
      ],
    });
    expect(afterDeactivate).not.toBeNull();
    expect(afterDeactivate!.priceMin).toBe("55.00");
    expect(afterDeactivate!.priceMax).toBe("55.00"); // only S is active
    expect(afterDeactivate!.variants).toHaveLength(2);
    const mVariant = afterDeactivate!.variants.find(
      (v) => JSON.stringify(v.optionValues) === JSON.stringify({ size: "m" }),
    );
    expect(mVariant!.id).toBe(originalIds.get(JSON.stringify({ size: "m" })));
    expect(mVariant!.active).toBe(false);

    // All variants inactive → range is NULL (flagged product, §3 comment).
    const allInactive = await updateProduct(tenantId, product.id, {
      variants: [
        { optionValues: { Size: "S" }, price: "55.00", active: false },
        { optionValues: { Size: "M" }, price: "80.00", active: false },
      ],
    });
    expect(allInactive!.priceMin).toBeNull();
    expect(allInactive!.priceMax).toBeNull();

    // Replacement set: unmatched existing rows are deleted, set stays ≥1.
    const replaced = await updateProduct(tenantId, product.id, {
      variants: [{ optionValues: { Size: "L" }, price: "60.00" }],
    });
    expect(replaced!.variants).toHaveLength(1);
    expect(replaced!.variants[0]!.optionValues).toEqual({ size: "l" });
    expect(replaced!.priceMin).toBe("60.00");
    expect(replaced!.priceMax).toBe("60.00");
  });

  it("patches product fields (null clears), leaves variants alone when not provided", async () => {
    const product = await createProduct(tenantId, {
      name: "Patch Me",
      description: "old",
      brand: "Acme",
      variants: [{ price: "10.00" }],
    });
    const updated = await updateProduct(tenantId, product.id, {
      name: "Patched",
      description: null,
      attributes: { Color: "Navy Blue" },
    });
    expect(updated!.name).toBe("Patched");
    expect(updated!.description).toBeNull();
    expect(updated!.brand).toBe("Acme"); // untouched
    expect(updated!.attributes).toEqual({
      color: "navy blue",
      color_display: "Navy Blue",
    });
    expect(updated!.variants).toHaveLength(1);
    expect(updated!.variants[0]!.id).toBe(product.variants[0]!.id);
  });

  it("rejects an empty variant replacement set (≥1 variant invariant)", async () => {
    const product = await createProduct(tenantId, {
      name: "Keep Variant",
      variants: [{ price: "10.00" }],
    });
    await expect(
      updateProduct(tenantId, product.id, { variants: [] }),
    ).rejects.toThrowError(); // zod min(1)
  });

  it("returns null for unknown and non-uuid ids", async () => {
    expect(await updateProduct(tenantId, randomUUID(), { name: "X" })).toBeNull();
    expect(await updateProduct(tenantId, "not-a-uuid", { name: "X" })).toBeNull();
  });
});

describe("deactivateProduct / getProduct", () => {
  it("soft-deletes (active=false), never removes the row", async () => {
    const product = await createProduct(tenantId, {
      name: "Retiring Product",
      variants: [{ price: "10.00" }],
    });
    const deactivated = await deactivateProduct(tenantId, product.id);
    expect(deactivated!.active).toBe(false);
    // still readable for the admin
    const fetched = await getProduct(tenantId, product.id);
    expect(fetched).not.toBeNull();
    expect(fetched!.active).toBe(false);
    expect(fetched!.variants).toHaveLength(1);
  });

  it("returns null for unknown ids", async () => {
    expect(await deactivateProduct(tenantId, randomUUID())).toBeNull();
    expect(await getProduct(tenantId, "not-a-uuid")).toBeNull();
  });
});

describe("priceRange (effective-now display range, list + detail)", () => {
  it("emits min/max of active variants' effectivePrice — reflecting sale prices, not base", async () => {
    const marker = randomUUID().slice(0, 8);
    const product = await createProduct(tenantId, {
      name: `Range Probe ${marker}`,
      productType: "variable",
      options: [{ name: "Size", values: ["S", "M"] }],
      variants: [
        { optionValues: { Size: "S" }, price: "100.00", salePrice: "80.00" }, // effective 80 (no dates = always in window)
        { optionValues: { Size: "M" }, price: "120.00" }, // effective 120
      ],
    });

    // DETAIL: range spans the sale-adjusted low to the base-priced high.
    const detail = await getProduct(tenantId, product.id);
    expect(detail!.priceRange).toEqual({ min: "80.00", max: "120.00" });
    // and it is exactly a selection of the per-variant effectivePrice fields.
    const effs = detail!.variants
      .filter((v) => v.active && v.effectivePrice !== null)
      .map((v) => v.effectivePrice);
    expect(effs).toEqual(expect.arrayContaining(["80.00", "120.00"]));

    // LIST: same range (the list serializer aggregates the same way).
    const list = await listProducts(tenantId, { search: `Range Probe ${marker}` });
    const listed = list.items.find((p) => p.id === product.id);
    expect(listed!.priceRange).toEqual({ min: "80.00", max: "120.00" });
  });

  it("collapses to a single point for a one-variant product", async () => {
    const product = await createProduct(tenantId, {
      name: "Single Range",
      variants: [{ price: "42.00" }],
    });
    const detail = await getProduct(tenantId, product.id);
    expect(detail!.priceRange).toEqual({ min: "42.00", max: "42.00" });
  });
});

describe("tenant isolation (belt-and-suspenders check on top of the RLS suite)", () => {
  it("a product is invisible to another tenant — read, update, deactivate", async () => {
    const product = await createProduct(tenantId, {
      name: "Isolation Probe",
      variants: [{ price: "10.00" }],
    });
    expect(await getProduct(otherTenantId, product.id)).toBeNull();
    expect(
      await updateProduct(otherTenantId, product.id, { name: "stolen" }),
    ).toBeNull();
    expect(await deactivateProduct(otherTenantId, product.id)).toBeNull();
    // and it is not in the other tenant's list
    const list = await listProducts(otherTenantId, { search: "Isolation Probe" });
    expect(list.total).toBe(0);
  });
});

describe("listProducts", () => {
  // Week-2 note: `search` moved from ILIKE to the SPEC §4 recall-first hybrid
  // (OR+prefix tsquery / word_similarity, blended rank), so the week-1
  // exact-substring assertions were amended to the new recall semantics.
  it("searches by name (§4 hybrid), filters by active, and paginates", async () => {
    const marker = randomUUID().slice(0, 8);
    const a = await createProduct(tenantId, {
      name: `Red Runner ${marker}`,
      variants: [{ price: "10.00" }],
    });
    await createProduct(tenantId, {
      name: `Blue Walker ${marker}`,
      variants: [{ price: "20.00" }],
    });

    const bySearch = await listProducts(tenantId, { search: `red runner ${marker}` });
    const names = bySearch.items.map((item) => item.name);
    // Recall-first: ANY shared token matches ("Blue Walker" shares the
    // marker token) — week-1 ILIKE would have returned only the exact hit.
    expect(names).toContain(`Red Runner ${marker}`);
    expect(names).toContain(`Blue Walker ${marker}`);
    // …but the blended ts_rank + word_similarity ORDER puts the full match first.
    expect(bySearch.items[0]!.name).toBe(`Red Runner ${marker}`);
    expect(bySearch.items[0]!.variants).toHaveLength(1);

    // tsquery metacharacters are STRIPPED (never a syntax error, never a
    // wildcard): '%marker' degrades to the bare marker token.
    const wildcard = await listProducts(tenantId, { search: `%${marker}` });
    expect(wildcard.total).toBe(2);

    await deactivateProduct(tenantId, a.id);
    const activeOnly = await listProducts(tenantId, {
      search: marker,
      active: true,
    });
    expect(activeOnly.total).toBe(1);
    expect(activeOnly.items[0]!.name).toBe(`Blue Walker ${marker}`);
    const inactiveOnly = await listProducts(tenantId, {
      search: marker,
      active: "false", // query-string form must coerce
    });
    expect(inactiveOnly.total).toBe(1);
    expect(inactiveOnly.items[0]!.name).toBe(`Red Runner ${marker}`);

    const paged = await listProducts(tenantId, {
      search: marker,
      page: "2",
      pageSize: "1",
    });
    expect(paged.total).toBe(2);
    expect(paged.items).toHaveLength(1);
    expect(paged.page).toBe(2);
    expect(paged.pageSize).toBe(1);
  });

  it("rejects malformed pagination", async () => {
    await expect(
      listProducts(tenantId, { page: "zero", pageSize: "10" }),
    ).rejects.toThrowError();
    await expect(listProducts(tenantId, { pageSize: 1000 })).rejects.toThrowError();
  });

  it("pushes category / attribute / maxPrice filters into SQL (not JS over a window)", async () => {
    const marker = randomUUID().slice(0, 8);
    await createProduct(tenantId, {
      name: `Leather Bag ${marker}`,
      category: `Bags ${marker}`,
      attributes: { material: "Leather", color: "Brown" },
      variants: [{ price: "40.00" }],
    });
    await createProduct(tenantId, {
      name: `Canvas Bag ${marker}`,
      category: `Bags ${marker}`,
      attributes: { material: "Canvas" },
      variants: [{ price: "90.00" }],
    });

    // category is case-insensitive (ilike)
    const byCat = await listProducts(tenantId, { category: `bags ${marker}` });
    expect(byCat.total).toBe(2);

    // attribute containment on normalized (lowercased) values, scoped by the
    // marker category so sibling tests' leather products don't bleed in
    const leather = await listProducts(tenantId, {
      category: `bags ${marker}`,
      filters: { material: "leather" },
    });
    expect(leather.items.map((i) => i.name)).toEqual([`Leather Bag ${marker}`]);

    // maxPrice against the denormalized parent price_min
    const cheap = await listProducts(tenantId, { category: `bags ${marker}`, maxPrice: 50 });
    expect(cheap.items.map((i) => i.name)).toEqual([`Leather Bag ${marker}`]);

    // combined filter is applied in SQL, so total reflects the filtered set
    const combined = await listProducts(tenantId, {
      category: `bags ${marker}`,
      filters: { material: "canvas" },
    });
    expect(combined.total).toBe(1);
    expect(combined.items[0]!.name).toBe(`Canvas Bag ${marker}`);
  });
});

describe("CoreError shape", () => {
  it("carries a typed code for route mapping", () => {
    const error = new CoreError("conflict", "duplicate");
    expect(error.code).toBe("conflict");
    expect(error.name).toBe("CoreError");
  });
});
