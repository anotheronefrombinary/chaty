/**
 * v1.3 catalog-parity — the HTTP isolation matrix for the new admin surface
 * (categories / brands / product-tags / promotions / translations / images +
 * the product list filters). Two users A/B via signup+bootstrap. Every cross-
 * tenant probe answers 404 uniformly (§8): under the caller's RLS context a
 * foreign row is indistinguishable from a missing one.
 *
 *   1. category CRUD happy path (parent+child, rename, tree productCount);
 *   2. reparent-cycle PATCH → 422 unprocessable;
 *   3. cross-tenant probes: A vs B's category/brand/promotion/translations → 404;
 *   4. promotions: percent_off ok, amount_off w/o currency → 400, dup code → 409;
 *   5. product-tags create/list/delete + foreign delete → 404;
 *   6. images upload with no UPLOADS_S3_* → 503 uploads_not_configured;
 *   7. translations PUT/GET/DELETE manual override + locale-not-enabled → 400;
 *   8. products list filters: categoryId (descendants) / status / stock;
 *   9. nested-id cross-tenant probes on a PATCH → 404, product row unchanged;
 *  10. uploads gate probe: side-effect-free 200 { productImages: false };
 *  11. envelope keys pinned so the Plan B contract is test-locked.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { api, CookieJar, startWebServer, type WebServer } from "./http-helpers.js";

const PASSWORD = "correct-horse-battery";
const run = Date.now().toString(36);
const emailA = `cat-a-${run}@iso.test`;
const emailB = `cat-b-${run}@iso.test`;

const jarA = new CookieJar();
const jarB = new CookieJar();

let server: WebServer | undefined;

// A's ids
let catParentId = "";
let catChildId = "";
let brandAId = "";
let tagAId = "";
let prodChildId = "";
let variantAId = "";
// B's ids (foreign — every A probe against these → 404)
let catBId = "";
let brandBId = "";
let tagBId = "";
let promoBId = "";
let prodBId = "";
let variantBId = "";

function rec(v: unknown): Record<string, unknown> {
  return (v ?? {}) as Record<string, unknown>;
}
function tenantOf(res: { body: unknown }): Record<string, unknown> {
  return rec(rec(res.body)["tenant"]);
}
function itemsOf(res: { body: unknown }): Array<Record<string, unknown>> {
  const items = rec(res.body)["items"];
  return Array.isArray(items) ? items.map(rec) : [];
}
function treeOf(res: { body: unknown }): Array<Record<string, unknown>> {
  const tree = rec(res.body)["tree"];
  return Array.isArray(tree) ? tree.map(rec) : [];
}

describe("catalog-parity admin API over HTTP", () => {
  beforeAll(async () => {
    server = await startWebServer();

    for (const [jar, email, name] of [
      [jarA, emailA, "Catalog User A"],
      [jarB, emailB, "Catalog User B"],
    ] as const) {
      const signup = await api(jar, "POST", "/api/auth/sign-up/email", {
        name,
        email,
        password: PASSWORD,
      });
      expect(signup.status, JSON.stringify(signup.body)).toBe(200);
    }
    const bootA = await api(jarA, "POST", "/api/admin/bootstrap", {
      businessName: "Catalog Shop A",
      currency: "USD",
    });
    expect(bootA.status, JSON.stringify(bootA.body)).toBe(201);

    const bootB = await api(jarB, "POST", "/api/admin/bootstrap", {
      businessName: "Catalog Shop B",
      currency: "USD",
    });
    expect(bootB.status, JSON.stringify(bootB.body)).toBe(201);

    // Seed B's foreign catalog rows once (the cross-tenant probe targets).
    const bCat = await api(jarB, "POST", "/api/admin/categories", { name: "B Category" });
    expect(bCat.status, JSON.stringify(bCat.body)).toBe(201);
    catBId = rec(bCat.body)["id"] as string;

    const bBrand = await api(jarB, "POST", "/api/admin/brands", { name: "B Brand" });
    expect(bBrand.status, JSON.stringify(bBrand.body)).toBe(201);
    brandBId = rec(bBrand.body)["id"] as string;

    const bTag = await api(jarB, "POST", "/api/admin/product-tags", { name: "B Tag" });
    expect(bTag.status, JSON.stringify(bTag.body)).toBe(201);
    tagBId = rec(bTag.body)["id"] as string;

    const bPromo = await api(jarB, "POST", "/api/admin/promotions", {
      name: "B Promo",
      type: "percent_off",
      config: { percent: 10 },
    });
    expect(bPromo.status, JSON.stringify(bPromo.body)).toBe(201);
    promoBId = rec(bPromo.body)["id"] as string;

    const bProd = await api(jarB, "POST", "/api/admin/products", {
      name: "B Product",
      variants: [{ price: "9.00", stockStatus: "in_stock" }],
    });
    expect(bProd.status, JSON.stringify(bProd.body)).toBe(201);
    prodBId = rec(bProd.body)["id"] as string;
    variantBId = (rec(bProd.body)["variants"] as Array<Record<string, unknown>>)[0]!["id"] as string;
  }, 180_000);

  afterAll(async () => {
    await server?.stop();
  }, 30_000);

  // ---- 1. category CRUD happy path -----------------------------------------
  it("creates a parent+child category, renames, and the tree GET shows productCount", async () => {
    const parent = await api(jarA, "POST", "/api/admin/categories", { name: "Kids" });
    expect(parent.status, JSON.stringify(parent.body)).toBe(201);
    catParentId = rec(parent.body)["id"] as string;

    const child = await api(jarA, "POST", "/api/admin/categories", {
      name: "Shoes",
      parentId: catParentId,
    });
    expect(child.status, JSON.stringify(child.body)).toBe(201);
    catChildId = rec(child.body)["id"] as string;

    // A product linked ONLY to the child (drives item 8 + item 9).
    const prod = await api(jarA, "POST", "/api/admin/products", {
      name: "Kid Sneaker",
      variants: [{ price: "12.00", stockStatus: "in_stock" }],
      categoryIds: [catChildId],
      tagIds: [],
    });
    expect(prod.status, JSON.stringify(prod.body)).toBe(201);
    prodChildId = rec(prod.body)["id"] as string;
    variantAId = (rec(prod.body)["variants"] as Array<Record<string, unknown>>)[0]!["id"] as string;

    // A tag + brand for A (matrix targets).
    const tag = await api(jarA, "POST", "/api/admin/product-tags", { name: "A Tag" });
    expect(tag.status, JSON.stringify(tag.body)).toBe(201);
    tagAId = rec(tag.body)["id"] as string;
    const brand = await api(jarA, "POST", "/api/admin/brands", { name: "A Brand" });
    expect(brand.status, JSON.stringify(brand.body)).toBe(201);
    brandAId = rec(brand.body)["id"] as string;

    // Link the tag onto the product so tagIds is non-empty for item 9.
    const linked = await api(jarA, "PATCH", `/api/admin/products/${prodChildId}`, {
      tagIds: [tagAId],
    });
    expect(linked.status, JSON.stringify(linked.body)).toBe(200);

    // Rename the parent.
    const renamed = await api(jarA, "PATCH", `/api/admin/categories/${catParentId}`, {
      name: "Children",
    });
    expect(renamed.status, JSON.stringify(renamed.body)).toBe(200);
    expect(rec(renamed.body)["name"]).toBe("Children");

    // Tree GET: { tree } envelope, parent shows a productCount (child link counts up-tree).
    const tree = await api(jarA, "GET", "/api/admin/categories");
    expect(tree.status).toBe(200);
    const roots = treeOf(tree);
    const parentNode = roots.find((n) => n["id"] === catParentId);
    expect(parentNode, "parent must be a root node").toBeTruthy();
    expect(typeof parentNode!["productCount"]).toBe("number");
  });

  // ---- 2. reparent-cycle → 422 ---------------------------------------------
  it("reparenting a category under its own descendant → 422 unprocessable", async () => {
    const res = await api(jarA, "PATCH", `/api/admin/categories/${catParentId}`, {
      parentId: catChildId,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(rec(res.body)["error"]).toBe("unprocessable");
  });

  // ---- 3. cross-tenant probes: foreign → 404 uniformly ---------------------
  it("A's PATCH/DELETE against B's category/brand/promotion → 404", async () => {
    for (const [entity, id] of [
      ["categories", catBId],
      ["brands", brandBId],
      ["promotions", promoBId],
    ] as const) {
      const patch = await api(jarA, "PATCH", `/api/admin/${entity}/${id}`, { name: "hijack" });
      expect(patch.status, `PATCH ${entity}`).toBe(404);
      const del = await api(jarA, "DELETE", `/api/admin/${entity}/${id}`);
      expect(del.status, `DELETE ${entity}`).toBe(404);
    }
  });

  it("A's GET translations for B's category id → 404 (entity not in tenant)", async () => {
    const res = await api(
      jarA,
      "GET",
      `/api/admin/translations?entityType=category&entityId=${catBId}`,
    );
    expect(res.status, JSON.stringify(res.body)).toBe(404);
  });

  // ---- 4. promotions -------------------------------------------------------
  it("POST percent_off ok; amount_off WITHOUT config.currency → 400; duplicate code → 409", async () => {
    const ok = await api(jarA, "POST", "/api/admin/promotions", {
      name: "A Percent",
      type: "percent_off",
      config: { percent: 15 },
      code: "SAVE15",
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);

    // §2: amount_off REQUIRES config.currency — the zod union rejects → 400.
    const noCurrency = await api(jarA, "POST", "/api/admin/promotions", {
      name: "Bad Amount",
      type: "amount_off",
      config: { amount: "5.00" },
    });
    expect(noCurrency.status, JSON.stringify(noCurrency.body)).toBe(400);

    // Duplicate code (case-insensitive uppercase) → conflict.
    const dup = await api(jarA, "POST", "/api/admin/promotions", {
      name: "Dup Code",
      type: "percent_off",
      config: { percent: 5 },
      code: "SAVE15",
    });
    expect(dup.status, JSON.stringify(dup.body)).toBe(409);
  });

  // ---- 5. product-tags CRUD + foreign delete -------------------------------
  it("product-tags create/list/delete; foreign delete → 404", async () => {
    const created = await api(jarA, "POST", "/api/admin/product-tags", { name: "Temp Tag" });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const tempId = rec(created.body)["id"] as string;

    const list = await api(jarA, "GET", "/api/admin/product-tags");
    expect(list.status).toBe(200);
    expect(itemsOf(list).some((t) => t["id"] === tempId)).toBe(true);

    const del = await api(jarA, "DELETE", `/api/admin/product-tags/${tempId}`);
    expect(del.status, JSON.stringify(del.body)).toBe(200);

    // Foreign delete → 404.
    const foreign = await api(jarA, "DELETE", `/api/admin/product-tags/${tagBId}`);
    expect(foreign.status).toBe(404);
  });

  // ---- 6. images upload gated (503 without S3) -----------------------------
  it("POST /api/admin/products/images with no UPLOADS_S3_* → 503 uploads_not_configured", async () => {
    const res = await api(jarA, "POST", "/api/admin/products/images");
    expect(res.status, JSON.stringify(res.body)).toBe(503);
    expect(rec(res.body)["error"]).toBe("uploads_not_configured");
  });

  // ---- 7. translations manual override lifecycle ---------------------------
  it("enables a locale, PUT manual → GET lists it → DELETE reverts; unenabled locale → 400", async () => {
    // §6 settings growth: enable 'ka'.
    const settings = await api(jarA, "PATCH", "/api/admin/tenant", {
      settings: { locales: ["ka"] },
    });
    expect(settings.status, JSON.stringify(settings.body)).toBe(200);

    const put = await api(jarA, "PUT", "/api/admin/translations", {
      entityType: "category",
      entityId: catParentId,
      locale: "ka",
      field: "name",
      text: "ბავშვები",
    });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    const row = rec(put.body);
    expect(row["locale"]).toBe("ka");
    expect(row["field"]).toBe("name");
    expect(row["text"]).toBe("ბავშვები");
    expect(row["source"]).toBe("manual");
    expect(typeof row["updatedAt"]).toBe("string");

    const list = await api(
      jarA,
      "GET",
      `/api/admin/translations?entityType=category&entityId=${catParentId}`,
    );
    expect(list.status).toBe(200);
    const rows = rec(list.body)["translations"] as Array<Record<string, unknown>>;
    expect(rows.some((r) => r["locale"] === "ka" && r["source"] === "manual")).toBe(true);

    const del = await api(jarA, "DELETE", "/api/admin/translations", {
      entityType: "category",
      entityId: catParentId,
      locale: "ka",
      field: "name",
    });
    expect(del.status, JSON.stringify(del.body)).toBe(200);

    const after = await api(
      jarA,
      "GET",
      `/api/admin/translations?entityType=category&entityId=${catParentId}`,
    );
    const afterRows = rec(after.body)["translations"] as Array<Record<string, unknown>>;
    expect(afterRows.some((r) => r["locale"] === "ka" && r["source"] === "manual")).toBe(false);

    // A locale that is not one of the tenant's enabled locales → 400.
    const badLocale = await api(jarA, "PUT", "/api/admin/translations", {
      entityType: "category",
      entityId: catParentId,
      locale: "de",
      field: "name",
      text: "Kinder",
    });
    expect(badLocale.status, JSON.stringify(badLocale.body)).toBe(400);
  });

  // ---- 8. product list filters ---------------------------------------------
  it("list filters: categoryId expands descendants; status and stock partition", async () => {
    // Descendant expansion: parent filter finds a product linked only to the child.
    const byParent = await api(
      jarA,
      "GET",
      `/api/admin/products?categoryId=${catParentId}`,
    );
    expect(byParent.status).toBe(200);
    expect(itemsOf(byParent).some((p) => p["id"] === prodChildId)).toBe(true);

    // A draft product is excluded from an active listing but present under ?status=draft.
    const draft = await api(jarA, "POST", "/api/admin/products", {
      name: "Draft Only",
      status: "draft",
      variants: [{ price: "3.00", stockStatus: "in_stock" }],
    });
    expect(draft.status, JSON.stringify(draft.body)).toBe(201);
    const draftId = rec(draft.body)["id"] as string;

    const activeList = await api(jarA, "GET", "/api/admin/products?status=active");
    expect(itemsOf(activeList).some((p) => p["id"] === draftId)).toBe(false);
    const draftList = await api(jarA, "GET", "/api/admin/products?status=draft");
    expect(itemsOf(draftList).some((p) => p["id"] === draftId)).toBe(true);

    // stock=out_of_stock returns only a product with no in-stock variant.
    const oos = await api(jarA, "POST", "/api/admin/products", {
      name: "Sold Out",
      variants: [{ price: "7.00", stockStatus: "out_of_stock" }],
    });
    expect(oos.status, JSON.stringify(oos.body)).toBe(201);
    const oosId = rec(oos.body)["id"] as string;

    const oosList = await api(jarA, "GET", "/api/admin/products?stock=out_of_stock");
    expect(itemsOf(oosList).some((p) => p["id"] === oosId)).toBe(true);
    expect(itemsOf(oosList).some((p) => p["id"] === prodChildId)).toBe(false);
  });

  // ---- 9. nested-id cross-tenant probes on a PATCH → 404, row unchanged -----
  it("A PATCHing its OWN product with B's nested ids → 404, product left unchanged", async () => {
    const before = await api(jarA, "GET", `/api/admin/products/${prodChildId}`);
    expect(before.status).toBe(200);
    const beforeCatLinks = (rec(before.body)["categoryLinks"] as unknown[]).length;
    const beforeTags = rec(before.body)["tagIds"] as string[];

    const probes: Array<Record<string, unknown>> = [
      { categoryIds: [catBId] },
      { tagIds: [tagBId] },
      { relations: [{ relatedProductId: prodBId, relation: "related" }] },
      { images: [{ url: "https://example.com/x.jpg", variantId: variantBId }] },
    ];
    for (const body of probes) {
      const res = await api(jarA, "PATCH", `/api/admin/products/${prodChildId}`, body);
      expect(res.status, `foreign nested ${Object.keys(body)[0]}`).toBe(404);
    }

    // A random nonexistent uuid → 404 too.
    const rnd = await api(jarA, "PATCH", `/api/admin/products/${prodChildId}`, {
      categoryIds: ["00000000-0000-4000-8000-000000000123"],
    });
    expect(rnd.status).toBe(404);

    // Nothing was written: the product's links/tags are unchanged.
    const after = await api(jarA, "GET", `/api/admin/products/${prodChildId}`);
    expect((rec(after.body)["categoryLinks"] as unknown[]).length).toBe(beforeCatLinks);
    expect(rec(after.body)["tagIds"]).toEqual(beforeTags);
    expect(rec(after.body)["images"]).toEqual([]);
    expect(rec(after.body)["relations"]).toEqual([]);
  });

  // ---- 10. uploads gate probe (side-effect-free) ---------------------------
  it("GET /api/admin/uploads/config → 200 { productImages: false }, per-tenant", async () => {
    const a = await api(jarA, "GET", "/api/admin/uploads/config");
    expect(a.status, JSON.stringify(a.body)).toBe(200);
    expect(rec(a.body)["productImages"]).toBe(false);

    const b = await api(jarB, "GET", "/api/admin/uploads/config");
    expect(b.status).toBe(200);
    expect(rec(b.body)["productImages"]).toBe(false);
  });

  // ---- 11. envelope keys pinned (Plan B contract lock) ---------------------
  it("collection envelopes: brands/product-tags/promotions → { items }, categories → { tree }", async () => {
    const brands = await api(jarA, "GET", "/api/admin/brands");
    expect(Array.isArray(rec(brands.body)["items"])).toBe(true);
    expect(itemsOf(brands).some((b) => b["id"] === brandAId)).toBe(true);

    const tags = await api(jarA, "GET", "/api/admin/product-tags");
    expect(Array.isArray(rec(tags.body)["items"])).toBe(true);

    const promos = await api(jarA, "GET", "/api/admin/promotions");
    expect(Array.isArray(rec(promos.body)["items"])).toBe(true);

    const cats = await api(jarA, "GET", "/api/admin/categories");
    expect(Array.isArray(rec(cats.body)["tree"])).toBe(true);

    // B never leaks into A's collections.
    expect(itemsOf(brands).some((b) => b["id"] === brandBId)).toBe(false);
    expect(treeOf(cats).some((c) => c["id"] === catBId)).toBe(false);
    // pin tenant identity is still A's (sanity).
    const tenant = await api(jarA, "GET", "/api/admin/tenant");
    expect(typeof tenantOf(tenant)["id"]).toBe("string");
  });
});
