/**
 * DB-backed listCategories tests — throwaway tenants in chaty_test, cleaned up
 * via the tenants FK cascade. listCategories groups the LIVE, priced catalog by
 * products.category; draft/archived/priceless rows never surface and one tenant
 * never sees another's categories.
 */
import { closePools, getAppDb, tenants } from "@chaty/db";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { listCategories } from "./categories";
import { drizzleOperators } from "./operators";
import { createProduct, deactivateProduct } from "./service";

const db = getAppDb();
let tenantId: string;
/** Second tenant — cross-tenant isolation probe. */
let otherTenantId: string;

beforeAll(async () => {
  const suffix = randomUUID();
  const rows = await db
    .insert(tenants)
    .values([
      {
        name: "Categories Test Shop",
        slug: `cat-test-${suffix}`,
        publicKey: `pk_test_cat_${suffix}`,
        settings: { currency: "GEL" },
      },
      {
        name: "Categories Other Shop",
        slug: `cat-other-${suffix}`,
        publicKey: `pk_test_cat_other_${suffix}`,
        settings: { currency: "GEL" },
      },
    ])
    .returning({ id: tenants.id });
  tenantId = rows[0]!.id;
  otherTenantId = rows[1]!.id;

  // Category "accessories" (lowercase): one ACTIVE priced product (40.00) +
  // one CHEAPER (10.00) product that we then deactivate — it must NOT count and
  // must NOT drag the floor to 10.00.
  await createProduct(tenantId, {
    name: "Rabbit",
    category: "accessories",
    variants: [{ price: "40.00" }],
  });
  const cheap = await createProduct(tenantId, {
    name: "Cheap Accessory",
    category: "accessories",
    variants: [{ price: "10.00" }],
  });
  await deactivateProduct(tenantId, cheap.id);

  // Category "Bathroom" (uppercase B): single active priced product — proves the
  // case-INSENSITIVE sort (raw ASCII would put 'B' before 'a').
  await createProduct(tenantId, {
    name: "Shampoo",
    category: "Bathroom",
    variants: [{ price: "15.00" }],
  });

  // Other tenant — must never leak into this tenant's overview.
  await createProduct(otherTenantId, {
    name: "Foreign Widget",
    category: "OtherCat",
    variants: [{ price: "5.00" }],
  });
});

afterAll(async () => {
  const { inArray } = drizzleOperators(db);
  await db
    .delete(tenants)
    .where(inArray(tenants.id, [tenantId, otherTenantId].filter(Boolean)));
  await closePools();
});

describe("listCategories", () => {
  it("groups LIVE priced products, case-insensitive asc, counting only active priced rows", async () => {
    const cats = await listCategories(tenantId);
    // sorted asc case-insensitively: accessories (a) before Bathroom (B)
    expect(cats.map((c) => c.category)).toEqual(["accessories", "Bathroom"]);

    const accessories = cats.find((c) => c.category === "accessories")!;
    // the deactivated 10.00 product is excluded from BOTH the count and the floor
    expect(accessories.productCount).toBe(1);
    expect(accessories.priceFrom).toBe("40.00");

    const bathroom = cats.find((c) => c.category === "Bathroom")!;
    expect(bathroom.productCount).toBe(1);
    expect(bathroom.priceFrom).toBe("15.00");
  });

  it("does not leak another tenant's categories (RLS + tenant_id belt)", async () => {
    const cats = await listCategories(tenantId);
    expect(cats.some((c) => c.category === "OtherCat")).toBe(false);
    // and the other tenant sees only its own
    const otherCats = await listCategories(otherTenantId);
    expect(otherCats.map((c) => c.category)).toEqual(["OtherCat"]);
  });
});
