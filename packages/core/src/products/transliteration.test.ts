/**
 * Georgian-Latin transliteration recall (SPEC §5 romanized search): a
 * Georgian-script product NAME must match a customer typing the romanized
 * latin, and vice-versa. DB-backed with a throwaway tenant, like
 * search.test.ts. Depends on migration 0019 (chaty_romanize /
 * chaty_search_tsquery / products.search_latin) being applied to chaty_test.
 */
import { closePools, getAppDb, tenants } from "@chaty/db";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { drizzleOperators } from "./operators";
import { createProduct, listProducts } from "./service";

const db = getAppDb();
let tenantId: string;

// chaty_romanize("დილდო") = "dildo": დ→d ი→i ლ→l დ→d ო→o (the 1:1 set).
const GEORGIAN_DILDO = "დილდო";

beforeAll(async () => {
  const suffix = randomUUID();
  const rows = await db
    .insert(tenants)
    .values({
      name: "Translit Test Shop",
      slug: `product-translit-test-${suffix}`,
      publicKey: `pk_test_product_translit_${suffix}`,
      settings: { currency: "USD" },
    })
    .returning({ id: tenants.id });
  tenantId = rows[0]!.id;

  // one active, priceable variant → product visible to agent search.
  await createProduct(tenantId, {
    name: GEORGIAN_DILDO,
    variants: [{ price: "29.00", stockQty: 5 }],
  });
});

afterAll(async () => {
  const { eq } = drizzleOperators(db);
  await db.delete(tenants).where(eq(tenants.id, tenantId));
  await closePools();
});

describe("listProducts Georgian-Latin transliteration (SPEC §5 romanized recall)", () => {
  it("matches a Georgian-script name when the customer types the romanized latin", async () => {
    // search_latin @@ chaty_search_tsquery('dildo'); the source arms cannot
    // (different script, zero shared trigrams).
    const result = await listProducts(tenantId, { search: "dildo" });
    const names = result.items.map((p) => p.name);
    expect(names).toContain(GEORGIAN_DILDO);
  });

  it("matches the same product when the customer types the Georgian script", async () => {
    const result = await listProducts(tenantId, { search: GEORGIAN_DILDO });
    const names = result.items.map((p) => p.name);
    expect(names).toContain(GEORGIAN_DILDO);
  });

  it("matches a romanized typo via the prefix-tsquery / romanized-trigram arm", async () => {
    // 'dild:*' prefix-matches the 'dildo' lexeme and word_similarity of the
    // romanized names clears 0.3.
    const result = await listProducts(tenantId, { search: "dild" });
    const names = result.items.map((p) => p.name);
    expect(names).toContain(GEORGIAN_DILDO);
  });

  it("does not match an unrelated latin query", async () => {
    const result = await listProducts(tenantId, { search: "banana" });
    expect(result.total).toBe(0);
  });
});
