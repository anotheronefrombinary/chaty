/**
 * DB-backed CSV import tests — own throwaway tenant on the dev database,
 * removed in afterAll via the tenants FK cascade.
 */
import { closePools, getAppDb, tenants } from "@chaty/db";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { drizzleOperators } from "../products/operators";
import { getProduct, listProducts } from "../products/service";
import { resolveCategoryFilter } from "../taxonomy/categories";
import { importProducts } from "./import";
import { parseCsv } from "./parse";

const db = getAppDb();
let tenantId: string;

beforeAll(async () => {
  const suffix = randomUUID();
  const rows = await db
    .insert(tenants)
    .values({
      name: "CSV Import Test Shop",
      slug: `core-csv-test-${suffix}`,
      publicKey: `pk_test_core_csv_${suffix}`,
      settings: { currency: "GEL" },
    })
    .returning({ id: tenants.id });
  tenantId = rows[0]!.id;
});

afterAll(async () => {
  const { eq } = drizzleOperators(db);
  await db.delete(tenants).where(eq(tenants.id, tenantId));
  await closePools();
});

const mapping = {
  name: "Product Name",
  price: "Price",
  sku: "SKU",
  description: "Description",
  brand: "Brand",
  stock_qty: "Qty",
  attributes: { material: "Material" },
};

const marker = randomUUID().slice(0, 8);

function findByName<T extends { name: string }>(items: T[], name: string): T {
  const found = items.find((p) => p.name === name);
  if (!found) throw new Error(`product ${name} should exist`);
  return found;
}

describe("importProducts", () => {
  it("creates products from mapped rows, collecting per-row errors", async () => {
    const csv =
      "Product Name,SKU,Price,Description,Brand,Qty,Material\n" +
      `Boot ${marker},BOOT-${marker},"1,299.00",Warm boot,Acme,4,Leather\n` +
      `Tee ${marker},,25.50,,Acme,0,Cotton\n` +
      `Broken ${marker},BRK-${marker},"12,50",,,,\n` + // European decimal comma → loud error
      `,NONAME-${marker},10.00,,,,\n`; // missing name
    const rows = parseCsv(csv);

    const result = await importProducts(tenantId, rows, mapping);
    expect(result.created).toBe(2);
    expect(result.updated).toBe(0);
    expect(result.errors).toHaveLength(2);
    expect(result.errors.map((e) => e.line).sort()).toEqual([4, 5]);
    expect(result.errors.find((e) => e.line === 4)!.reason).toMatch(/price/i);
    expect(result.errors.find((e) => e.line === 5)!.reason).toMatch(/name/i);

    const list = await listProducts(tenantId, { search: marker });
    expect(list.total).toBe(2);

    const boot = findByName(list.items, `Boot ${marker}`);
    const bootFull = await getProduct(tenantId, boot.id);
    expect(bootFull!.source).toBe("csv");
    expect(bootFull!.externalId).toBe(`BOOT-${marker}`); // sku wins
    expect(bootFull!.currency).toBe("GEL"); // tenant currency, not USD
    expect(bootFull!.attributes).toEqual({
      material: "leather",
      material_display: "Leather",
    });
    expect(bootFull!.variants).toHaveLength(1);
    expect(bootFull!.variants[0]!.price).toBe("1299.00"); // thousands comma stripped
    expect(bootFull!.variants[0]!.sku).toBe(`BOOT-${marker}`);
    expect(bootFull!.variants[0]!.stockQty).toBe(4);
    expect(bootFull!.variants[0]!.stockStatus).toBe("in_stock");
    expect(bootFull!.priceMin).toBe("1299.00");

    const tee = findByName(list.items, `Tee ${marker}`);
    const teeFull = await getProduct(tenantId, tee.id);
    // no sku → external_id is the lowercased-trimmed name
    expect(teeFull!.externalId).toBe(`tee ${marker}`);
    expect(teeFull!.variants[0]!.stockQty).toBe(0);
    expect(teeFull!.variants[0]!.stockStatus).toBe("out_of_stock");
  });

  it("re-import upserts on (tenant, csv, external_id) — updates in place, keeps variant ids", async () => {
    const before = await listProducts(tenantId, { search: `Boot ${marker}` });
    const bootBefore = await getProduct(
      tenantId,
      findByName(before.items, `Boot ${marker}`).id,
    );
    const variantIdBefore = bootBefore!.variants[0]!.id;

    const csv =
      "Product Name,SKU,Price,Description,Brand,Qty,Material\n" +
      `Boot ${marker} v2,BOOT-${marker},999.00,,Acme,0,Suede\n`;
    const result = await importProducts(tenantId, parseCsv(csv), mapping);
    expect(result.created).toBe(0);
    expect(result.updated).toBe(1);
    expect(result.errors).toEqual([]);

    const bootAfter = await getProduct(tenantId, bootBefore!.id);
    expect(bootAfter!.name).toBe(`Boot ${marker} v2`);
    expect(bootAfter!.description).toBeNull(); // mapped-but-empty column clears
    expect(bootAfter!.variants).toHaveLength(1);
    expect(bootAfter!.variants[0]!.id).toBe(variantIdBefore); // matched, not churned
    expect(bootAfter!.variants[0]!.price).toBe("999.00");
    expect(bootAfter!.variants[0]!.stockStatus).toBe("out_of_stock");
    expect(bootAfter!.priceMin).toBe("999.00");
    expect(bootAfter!.priceMax).toBe("999.00");
    expect(bootAfter!.attributes).toEqual({
      material: "suede",
      material_display: "Suede",
    });
    // catalog did not grow — count the Boot rows, not the result set: since
    // the week-2 §4 recall upgrade, the marker token also surfaces `Tee ${marker}`
    const after = await listProducts(tenantId, { search: `Boot ${marker}` });
    expect(
      after.items.filter((p) => p.name.startsWith(`Boot ${marker}`)),
    ).toHaveLength(1);
  });

  it("a duplicate external_id inside one file updates the first occurrence", async () => {
    const dup = randomUUID().slice(0, 8);
    const csv =
      "Product Name,SKU,Price\n" +
      `First ${dup},DUP-${dup},10.00\n` +
      `Second ${dup},DUP-${dup},20.00\n`;
    const result = await importProducts(
      tenantId,
      parseCsv(csv),
      { name: "Product Name", price: "Price", sku: "SKU" },
    );
    expect(result.created).toBe(1);
    expect(result.updated).toBe(1);
    const list = await listProducts(tenantId, { search: dup });
    expect(list.total).toBe(1);
    expect(list.items[0]!.name).toBe(`Second ${dup}`);
    expect(list.items[0]!.variants[0]!.price).toBe("20.00");
  });

  it("matches mapped header names case-insensitively, rejects unknown columns loudly", async () => {
    const ci = randomUUID().slice(0, 8);
    const result = await importProducts(
      tenantId,
      parseCsv(`NAME,PRICE\nCase Test ${ci},5.00\n`),
      { name: "Name", price: "Price" },
    );
    expect(result.created).toBe(1);

    await expect(
      importProducts(tenantId, parseCsv("a,b\n1,2\n"), {
        name: "Missing Column",
        price: "b",
      }),
    ).rejects.toMatchObject({ name: "CoreError", code: "validation" });
  });

  it("rejects a payload without data rows", async () => {
    await expect(
      importProducts(tenantId, [["name", "price"]], {
        name: "name",
        price: "price",
      }),
    ).rejects.toThrowError(); // zod min(2)
  });

  it("v1.3 columns: category path auto-vivifies (leaf = primary), brand + tags matched-or-created, explicit-unit ints enforced", async () => {
    const rows = [
      ["name", "price", "cat", "brand", "tags", "weight_g", "sale_price", "sale_starts_at", "status", "min"],
      ["Parity tee", "25.00", "Apparel > Shirts", "CsvBrand", "summer;new", "180", "19.99", "2026-07-01T00:00:00Z", "active", "2"],
      ["Bad weight", "10.00", "", "", "", "1.5", "", "", "", ""],       // non-integer grams → row error
      ["Bad status", "10.00", "", "", "", "", "", "", "hidden", ""],    // unknown status → row error
    ];
    const mapping = {
      name: "name", price: "price", category: "cat", brand: "brand", tags: "tags",
      weight_g: "weight_g", sale_price: "sale_price", sale_starts_at: "sale_starts_at",
      status: "status", min_order_qty: "min",
    };
    const result = await importProducts(tenantId, rows, mapping);
    expect(result.created).toBe(1);
    expect(result.errors).toEqual([
      { line: 3, reason: expect.stringContaining("weight_g") },
      { line: 4, reason: expect.stringContaining("status") },
    ]);

    const list = await listProducts(tenantId, { search: "Parity tee" });
    const p = list.items[0]!;
    expect(p.category).toBe("Shirts");                    // leaf = primary → denorm
    expect(p.brand).toBe("CsvBrand");
    expect(p.minOrderQty).toBe(2);
    expect(p.variants[0]!.salePrice).toBe("19.99");
    expect(p.variants[0]!.weightG).toBe(180);
    // Re-import: same path/brand/tags MATCH instead of duplicating.
    const again = await importProducts(tenantId, rows.slice(0, 2), mapping);
    expect(again.updated).toBe(1);
    const cats = await resolveCategoryFilter(tenantId, "Apparel");
    expect(cats.length).toBe(2); // Apparel + Shirts, no duplicates
  });

  it("depth-7 category path is a per-row error (cap 6), not a crash", async () => {
    const path = ["L1","L2","L3","L4","L5","L6","L7"].join(" > ");
    const rows = [["name","price","cat"],["Deep product","5.00",path]];
    const result = await importProducts(tenantId, rows, { name: "name", price: "price", category: "cat" });
    expect(result.errors[0]!.reason).toMatch(/depth/i);
  });
});
