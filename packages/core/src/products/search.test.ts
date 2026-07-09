/**
 * Product search recall tests — SPEC §4 recall-first hybrid (week 2 upgrade
 * of listProducts.search) + orPrefixTsquery sanitization. DB-backed with a
 * throwaway tenant, like service.test.ts.
 *
 * What is deliberately NOT asserted: "red summer dress" surfacing "Crimson
 * Maxi Dress" through crimson≈red SEMANTICS — that needs real embeddings
 * (the §7.1 pointer chunks + vec arm). Here it surfaces only because it
 * shares the literal token "dress"; a zero-token-overlap paraphrase
 * ("scarlet gown") must NOT match.
 */
import { closePools, getAppDb, tenants } from "@chaty/db";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { orPrefixTsquery } from "./normalize";
import { drizzleOperators } from "./operators";
import { createProduct, listProducts } from "./service";

const db = getAppDb();
let tenantId: string;

beforeAll(async () => {
  const suffix = randomUUID();
  const rows = await db
    .insert(tenants)
    .values({
      name: "Search Test Shop",
      slug: `product-search-test-${suffix}`,
      publicKey: `pk_test_product_search_${suffix}`,
      settings: { currency: "USD" },
    })
    .returning({ id: tenants.id });
  tenantId = rows[0]!.id;

  await createProduct(tenantId, {
    name: "Crimson Maxi Dress",
    variants: [{ price: "89.00", stockQty: 4 }],
  });
  await createProduct(tenantId, {
    name: "Summer Linen Shirt",
    variants: [{ price: "45.00", stockQty: 0 }],
  });
  await createProduct(tenantId, {
    name: "Red Cotton Socks",
    variants: [{ price: "6.50" }], // stockQty omitted → stock_status 'unknown'
  });
  await createProduct(tenantId, {
    name: "Velvet Armchair",
    variants: [{ price: "410.00", stockQty: 2 }],
  });
});

afterAll(async () => {
  const { eq } = drizzleOperators(db);
  await db.delete(tenants).where(eq(tenants.id, tenantId));
  await closePools();
});

describe("orPrefixTsquery (SPEC §4 sanitizer)", () => {
  it("turns words into OR'd prefix lexemes", () => {
    expect(orPrefixTsquery("red summer dress")).toBe(
      "red:* | summer:* | dress:*",
    );
    expect(orPrefixTsquery("  Runner  ")).toBe("Runner:*");
  });

  it("strips every tsquery metacharacter — & | ! ( ) : * ' < > - and friends", () => {
    expect(orPrefixTsquery("a & b | (c) !d:* 'e' <f> g-h")).toBe(
      "a:* | b:* | c:* | d:* | e:* | f:* | g:* | h:*",
    );
    // punctuation beyond the SPEC list can't produce tsquery syntax errors either
    expect(orPrefixTsquery('size,\\40 "large"')).toBe("size:* | 40:* | large:*");
  });

  it("returns null when nothing survives", () => {
    expect(orPrefixTsquery("&|!():*'<>-")).toBeNull();
    expect(orPrefixTsquery("   ")).toBeNull();
    expect(orPrefixTsquery("!!! ---")).toBeNull();
  });

  it("preserves unicode tokens (Georgian shoppers exist)", () => {
    expect(orPrefixTsquery("წითელი კაბა")).toBe("წითელი:* | კაბა:*");
    expect(orPrefixTsquery("déjà-vu l'été")).toBe("déjà:* | vu:* | l:* | été:*");
  });
});

describe("listProducts search — SPEC §4 recall", () => {
  it("multi-token query matches products sharing ANY token (the plainto AND-trap)", async () => {
    // plainto_tsquery would AND red & summer & dress → zero rows here.
    const result = await listProducts(tenantId, { search: "red summer dress" });
    const names = result.items.map((p) => p.name);
    expect(names).toContain("Red Cotton Socks"); // shares "red"
    expect(names).toContain("Summer Linen Shirt"); // shares "summer"
    expect(names).toContain("Crimson Maxi Dress"); // shares "dress" (token, not semantics)
    expect(names).not.toContain("Velvet Armchair"); // shares nothing
  });

  it("zero-token-overlap paraphrases do NOT match (semantic recall needs real embeddings)", async () => {
    const result = await listProducts(tenantId, { search: "scarlet gown" });
    expect(result.total).toBe(0);
  });

  it("misspelled exact name matches via the word_similarity arm alone (ts_rank 0)", async () => {
    // Neither token is a PREFIX of a real token ("velvvet", "armchairr"),
    // so the tsquery arm contributes nothing — this is pure word_similarity
    // with the product NAME as the needle.
    const result = await listProducts(tenantId, { search: "velvvet armchairr" });
    const names = result.items.map((p) => p.name);
    expect(names).toContain("Velvet Armchair");
  });

  it("blended (not lexicographic) rank: a strong fuzzy-only hit outranks a weak one-token prefix match", async () => {
    // "Summer Linen Shirt" matches summer:* (ts_rank ≈ 0.02) but the fuzzy
    // score for "Velvet Armchair" (word_similarity ≈ 0.78, ts_rank 0) must
    // put the armchair first under coalesce(ts_rank,0)+word_similarity DESC.
    const result = await listProducts(tenantId, {
      search: "summer velvvet armchairr",
    });
    const names = result.items.map((p) => p.name);
    expect(names).toContain("Velvet Armchair");
    expect(names).toContain("Summer Linen Shirt");
    expect(result.items[0]!.name).toBe("Velvet Armchair");
  });

  it("metacharacter-only search rides the word_similarity arm (tsquery null), matching nothing here", async () => {
    const result = await listProducts(tenantId, { search: "!!!" });
    expect(result.total).toBe(0);
  });
});

describe("listProducts inStockOnly — §4 EXISTS variant guard", () => {
  it("keeps only products with an ACTIVE in_stock variant (out_of_stock and unknown drop)", async () => {
    const result = await listProducts(tenantId, { inStockOnly: true });
    const names = result.items.map((p) => p.name);
    expect(names).toContain("Crimson Maxi Dress");
    expect(names).toContain("Velvet Armchair");
    expect(names).not.toContain("Summer Linen Shirt"); // out_of_stock
    expect(names).not.toContain("Red Cotton Socks"); // unknown
  });

  it("combines with search and coerces the query-string form", async () => {
    const result = await listProducts(tenantId, {
      search: "dress shirt socks armchair",
      inStockOnly: "true",
    });
    const names = result.items.map((p) => p.name);
    expect(names).toContain("Crimson Maxi Dress");
    expect(names).not.toContain("Summer Linen Shirt");
    expect(names).not.toContain("Red Cotton Socks");
  });

  it("false/absent leaves un-priceable products visible to the admin", async () => {
    const all = await listProducts(tenantId, { inStockOnly: false });
    expect(all.total).toBe(4);
  });
});
