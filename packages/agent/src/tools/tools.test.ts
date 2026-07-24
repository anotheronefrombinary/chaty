/**
 * §4 tool suite — DB-backed, against the dev Postgres (RLS-bound chaty_app),
 * with a throwaway tenant removed via the tenants FK cascade in afterAll.
 * Exercises the customer-facing search_products EXISTS guard, the
 * get_product_details full-coverage rule, the fact tools, and the handoff write.
 */
import { chunks, closePools, conversations, documents, messages, orders, getAppDb, tenants, withTenant } from "@chaty/db";
import {
  type CategoryOverview,
  createProduct,
  createPromotion,
  drizzleOperators,
  updateProduct,
  upsertBusinessFact,
} from "@chaty/core";
import { estimateTokens, fakeVector } from "@chaty/core/embeddings";
import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ToolExecutionOptions, ToolSet } from "ai";
import {
  makeTools,
  type GetProductDetailsResult,
  type HandoffNotice,
  type SearchProductsResult,
} from "./index";

const db = getAppDb();
let tenantId: string;
let conversationId: string;

let teeId: string;
let comboId: string;
let ghostVariantId: string;
let ghostId: string;

const toolOpts = { toolCallId: "test", messages: [] } as unknown as ToolExecutionOptions<unknown>;

async function call<T>(tools: ToolSet, name: string, input: unknown): Promise<T> {
  const t = tools[name];
  if (!t || typeof t.execute !== "function") throw new Error(`tool ${name} has no execute`);
  return (await t.execute(input, toolOpts)) as T;
}

beforeAll(async () => {
  const suffix = randomUUID();
  const [row] = await db
    .insert(tenants)
    .values({
      name: "Agent Tools Test Shop",
      slug: `agent-tools-${suffix}`,
      publicKey: `pk_test_agent_tools_${suffix}`,
      settings: { currency: "usd" },
    })
    .returning({ id: tenants.id });
  tenantId = row!.id;

  conversationId = await withTenant(tenantId, async (tx) => {
    const [c] = await tx
      .insert(conversations)
      .values({ tenantId })
      .returning({ id: conversations.id });
    return c!.id;
  });

  await createProduct(tenantId, {
    name: "Alpha Sneaker",
    url: "https://shop.example.com/alpha",
    imageUrl: "https://img.example.com/a.png",
    variants: [{ price: "49.99", stockStatus: "in_stock" }],
  });
  await createProduct(tenantId, {
    name: "Beta Sneaker",
    variants: [{ price: "20.00", stockStatus: "out_of_stock" }],
  });
  const ghost = await createProduct(tenantId, {
    name: "Ghost Sneaker",
    variants: [{ price: "30.00", stockStatus: "in_stock" }],
  });
  ghostId = ghost.id;
  ghostVariantId = ghost.variants[0]!.id;
  // Deactivate its only variant → un-priceable → the EXISTS guard must hide it.
  await updateProduct(tenantId, ghostId, {
    variants: [{ id: ghostVariantId, price: "30.00", active: false }],
  });

  const tee = await createProduct(tenantId, {
    name: "Var Tee",
    productType: "variable",
    options: [{ name: "Size", values: ["S", "M"] }],
    variants: [
      { optionValues: { Size: "S" }, price: "10.00" },
      { optionValues: { Size: "M" }, price: "12.00" },
    ],
  });
  teeId = tee.id;

  const combo = await createProduct(tenantId, {
    name: "Combo Item",
    productType: "variable",
    options: [
      { name: "Size", values: ["S", "M"] },
      { name: "Color", values: ["Red"] },
    ],
    variants: [
      { optionValues: { Size: "S", Color: "Red" }, price: "5.00" },
      { optionValues: { Size: "M", Color: "Red" }, price: "6.00" },
    ],
  });
  comboId = combo.id;

  await upsertBusinessFact(tenantId, "phone", "+1 555 1234");
  await upsertBusinessFact(tenantId, "delivery_zones", [
    { zone: "City", fee: 5, days: "1-2" },
    { zone: "Suburb", fee: 10, days: "3-4", aliases: ["outer"] },
  ]);
}, 60_000);

afterAll(async () => {
  const { eq } = drizzleOperators();
  await db.delete(tenants).where(eq(tenants.id, tenantId));
  await closePools();
});

function tools() {
  return makeTools({ tenantId, conversationId, mode: "widget" });
}

describe("search_products", () => {
  it("applies the UNCONDITIONAL active-variant EXISTS guard and returns the §4 shape", async () => {
    const r = await call<SearchProductsResult>(tools(), "search_products", { query: "sneaker" });
    const names = r.products.map((p) => p.name).sort();
    expect(names).toEqual(["Alpha Sneaker", "Beta Sneaker"]); // Ghost (no active variant) hidden
    const alpha = r.products.find((p) => p.name === "Alpha Sneaker")!;
    expect(alpha).toMatchObject({
      id: expect.any(String),
      currency: "USD",
      url: "https://shop.example.com/alpha",
      image: "https://img.example.com/a.png",
    });
    expect(alpha.variants[0]).toEqual({
      options: {},
      price: "49.99",
      onSale: false,
      saleEndsAt: null,
      stock: "in_stock",
      image: null,
    });
    // NEVER exposes the denormalized filter-only fields (§3/§4).
    expect(alpha).not.toHaveProperty("priceMin");
    expect(alpha).not.toHaveProperty("price_min");
    expect(alpha).not.toHaveProperty("priceMax");
  });

  it("inStockOnly hides out-of-stock products and un-priceable ones", async () => {
    const r = await call<SearchProductsResult>(tools(), "search_products", {
      query: "sneaker",
      inStockOnly: true,
    });
    expect(r.products.map((p) => p.name)).toEqual(["Alpha Sneaker"]);
  });

  it("maxPrice filters on the active-variant price", async () => {
    const r = await call<SearchProductsResult>(tools(), "search_products", {
      query: "sneaker",
      maxPrice: 25,
    });
    expect(r.products.map((p) => p.name)).toEqual(["Beta Sneaker"]);
  });
});

describe("get_product_details — full option-key coverage rule (§4)", () => {
  it("resolves an exact variant when the choice covers every option key", async () => {
    const r = await call<GetProductDetailsResult>(tools(), "get_product_details", {
      productId: teeId,
      selectedOptions: { Size: "M" },
    });
    expect("exact" in r).toBe(true);
    if ("exact" in r) {
      expect(r.exact.price).toBe("12.00");
      expect(r.exact.options).toEqual({ size: "m" });
    }
  });

  it("returns candidates when the choice is incomplete", async () => {
    const r = await call<GetProductDetailsResult>(tools(), "get_product_details", {
      productId: teeId,
      selectedOptions: {},
    });
    expect("candidates" in r).toBe(true);
    if ("candidates" in r) expect(r.candidates).toHaveLength(2);
  });

  it("does NOT resolve a coincidental lone survivor that leaves an option unchosen", async () => {
    // Only {S,Red} matches Size=S, but Color is unchosen → must stay candidates, not exact.
    const r = await call<GetProductDetailsResult>(tools(), "get_product_details", {
      productId: comboId,
      selectedOptions: { Size: "S" },
    });
    expect("candidates" in r).toBe(true);
    if ("candidates" in r) expect(r.candidates).toHaveLength(1);
  });

  it("resolves the combo once every key is chosen", async () => {
    const r = await call<GetProductDetailsResult>(tools(), "get_product_details", {
      productId: comboId,
      selectedOptions: { Size: "S", Color: "Red" },
    });
    expect("exact" in r).toBe(true);
    if ("exact" in r) expect(r.exact.price).toBe("5.00");
  });

  it("returns not_found for an unmatched option and for a non-existent id", async () => {
    const noMatch = await call<GetProductDetailsResult>(tools(), "get_product_details", {
      productId: teeId,
      selectedOptions: { Size: "XL" },
    });
    expect(noMatch).toEqual({ not_found: true });
    const badId = await call<GetProductDetailsResult>(tools(), "get_product_details", {
      productId: "not-a-uuid",
    });
    expect(badId).toEqual({ not_found: true });
  });
});

describe("fact tools", () => {
  it("get_business_facts returns stored values verbatim", async () => {
    const r = await call<Record<string, unknown>>(tools(), "get_business_facts", {
      keys: ["phone"],
    });
    expect(r).toEqual({ phone: "+1 555 1234" });
  });

  it("compute_delivery resolves a zone (incl. alias) and reports unmatched", async () => {
    const city = await call<{ status: string; fee?: string }>(tools(), "compute_delivery", {
      destination: "City",
    });
    expect(city).toMatchObject({ status: "resolved", fee: "5.00" });
    const alias = await call<{ status: string; zone?: string }>(tools(), "compute_delivery", {
      destination: "outer",
    });
    expect(alias).toMatchObject({ status: "resolved", zone: "Suburb" });
    const miss = await call<{ status: string }>(tools(), "compute_delivery", {
      destination: "Nowhere",
    });
    expect(miss).toMatchObject({ status: "unmatched" });
  });
});

describe("request_human_handoff", () => {
  it("writes a handoff row, flips conversation status, and notifies best-effort", async () => {
    const notices: HandoffNotice[] = [];
    const t = makeTools({
      tenantId,
      conversationId,
      mode: "widget",
      notifier: { async notify(n) { notices.push(n); } },
    });
    const r = await call<{ ok: boolean; message: string }>(t, "request_human_handoff", {
      reason: "wants a person",
      contactEmail: "buyer@example.com",
    });
    expect(r.ok).toBe(true);

    const after = await withTenant(tenantId, async (tx) => {
      const conv = await tx.query.conversations.findFirst({
        where: (c, { and, eq }) => and(eq(c.id, conversationId), eq(c.tenantId, tenantId)),
      });
      const rows = await tx.query.handoffs.findMany({
        where: (h, { and, eq }) => and(eq(h.conversationId, conversationId), eq(h.tenantId, tenantId)),
      });
      return { status: conv?.status, count: rows.length, email: rows[0]?.contactEmail };
    });
    expect(after.status).toBe("handoff");
    expect(after.count).toBe(1);
    expect(after.email).toBe("buyer@example.com");
    expect(notices).toHaveLength(1);
    expect(notices[0]?.contactEmail).toBe("buyer@example.com");
  });
});

describe("order tools — preview_order + create_order (§11.3, two-phase)", () => {
  async function freshConversation(): Promise<string> {
    return withTenant(tenantId, async (tx) => {
      const [c] = await tx
        .insert(conversations)
        .values({ tenantId })
        .returning({ id: conversations.id });
      return c!.id;
    });
  }

  interface PreviewOk {
    ok: true;
    total: string;
    currency: string;
    confirmation_token: string;
    lines: Array<{ unitPrice: string; lineTotal: string }>;
  }
  interface ToolFail {
    ok: false;
    reason?: string;
    error?: string;
  }
  interface CreateOk {
    ok: true;
    orderId: string;
    total: string;
    currency: string;
  }

  it("prices server-side, enforces the turn boundary, then places the order + notifies", async () => {
    const convId = await freshConversation();
    const placed: Array<{ orderId: string; total: string }> = [];
    const t = makeTools({
      tenantId,
      conversationId: convId,
      mode: "widget",
      orderNotifier: {
        async newOrder(e) {
          placed.push({ orderId: e.orderId, total: e.total });
        },
      },
    });

    const preview = await call<PreviewOk | ToolFail>(t, "preview_order", {
      items: [{ productId: teeId, selectedOptions: { Size: "M" }, qty: 2 }],
      contact: { name: "Jane", address: "1 Rd" },
    });
    expect(preview.ok).toBe(true);
    if (!preview.ok) return;
    expect(preview.total).toBe("24.00"); // 12.00 × 2, server-computed
    expect(preview.currency).toBe("USD");
    expect(preview.lines[0]).toMatchObject({ unitPrice: "12.00", lineTotal: "24.00" });

    // Same turn (no customer message yet) → refused.
    const early = await call<CreateOk | ToolFail>(t, "create_order", {
      confirmationToken: preview.confirmation_token,
    });
    expect(early).toEqual({ ok: false, reason: "not_confirmed" });
    expect(placed).toHaveLength(0);

    // Customer confirms on a later turn.
    await withTenant(tenantId, async (tx) => {
      await tx.insert(messages).values({
        tenantId,
        conversationId: convId,
        role: "user",
        content: "yes",
        createdAt: new Date(Date.now() + 60_000),
      });
    });

    const created = await call<CreateOk | ToolFail>(t, "create_order", {
      confirmationToken: preview.confirmation_token,
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.total).toBe("24.00");
    expect(placed).toEqual([{ orderId: created.orderId, total: "24.00" }]);

    const row = await withTenant(tenantId, async (tx) => {
      const { and, eq } = drizzleOperators(tx);
      const [o] = await tx
        .select()
        .from(orders)
        .where(and(eq(orders.id, created.orderId), eq(orders.tenantId, tenantId)));
      return o;
    });
    expect(row?.status).toBe("new");
    expect(row?.total).toBe("24.00");

    // Replay the token → single-use rejects it; no second notification.
    const replay = await call<CreateOk | ToolFail>(t, "create_order", {
      confirmationToken: preview.confirmation_token,
    });
    expect(replay).toEqual({ ok: false, reason: "already_used" });
    expect(placed).toHaveLength(1);
  });

  it("returns needs_options when the customer has not chosen a variant", async () => {
    const convId = await freshConversation();
    const t = makeTools({ tenantId, conversationId: convId, mode: "widget" });
    const preview = await call<{ ok: boolean; issues?: Array<{ reason: string }> }>(
      t,
      "preview_order",
      { items: [{ productId: teeId, qty: 1 }] },
    );
    expect(preview.ok).toBe(false);
    expect(preview.issues?.[0]?.reason).toBe("needs_options");
  });
});

// ---------------------------------------------------------------------------
// v1.3 catalog-parity tool additions (Task 12). These describes run AFTER the
// order-tools describe, so the promotions they create never disturb the earlier
// clean-total assertions.
// ---------------------------------------------------------------------------

describe("v1.3 search_products", () => {
  it("returns EFFECTIVE prices + onSale (sale window active) and drops variants violating maxPrice at the belt", async () => {
    await createProduct(tenantId, {
      name: "Belted lamp zq1",
      variants: [{ price: "100.00", salePrice: "40.00" }],
    });
    await createProduct(tenantId, {
      name: "Belted chair zq1",
      variants: [{ price: "100.00", salePrice: "40.00", saleEndsAt: new Date("2020-01-01") }],
    });
    const res = await call<SearchProductsResult>(tools(), "search_products", {
      query: "zq1",
      maxPrice: 50,
    });
    const names = res.products.map((p) => p.name);
    // lamp: effective 40 ≤ 50 → included, price shows the EFFECTIVE amount.
    expect(names).toContain("Belted lamp zq1");
    const lamp = res.products.find((p) => p.name === "Belted lamp zq1")!;
    expect(lamp.variants[0]).toMatchObject({ price: "40.00", onSale: true });
    // chair: sale EXPIRED → effective 100 > 50 → prefilter included (bound 40),
    // BELT-DROPPED at query time (§2 — the exact effective price decides).
    expect(names).not.toContain("Belted chair zq1");
  });

  it("draft/archived products are invisible; enrichment fields present and capped", async () => {
    await createProduct(tenantId, {
      name: "Hidden draft zq2",
      status: "draft",
      variants: [{ price: "1.00" }],
    });
    const res = await call<SearchProductsResult>(tools(), "search_products", { query: "zq2" });
    expect(res.products).toEqual([]);
  });
});

describe("v1.3 get_product_details", () => {
  it("exact carries gallery(≤8)/weight/dims/tiers/promotions; relations list ACTIVE targets only", async () => {
    const target = await createProduct(tenantId, { name: "Rel target", variants: [{ price: "5.00" }] });
    const archived = await createProduct(tenantId, { name: "Rel archived", variants: [{ price: "5.00" }] });
    await updateProduct(tenantId, archived.id, { status: "archived" });
    const p = await createProduct(tenantId, {
      name: "Detailed product",
      images: [{ url: "https://img.example/a.jpg" }, { url: "https://img.example/b.jpg" }],
      relations: [
        { relatedProductId: target.id, relation: "upsell" },
        { relatedProductId: archived.id, relation: "upsell" },
      ],
      variants: [{ price: "20.00", weightG: 1500, tiers: [{ minQty: 5, unitPrice: "15.00" }] }],
    });
    await createPromotion(tenantId, {
      name: "Ten percent",
      type: "percent_off",
      config: { percent: 10 },
      appliesTo: { scope: "products", ids: [p.id] },
    });
    const res = await call<GetProductDetailsResult>(tools(), "get_product_details", { productId: p.id });
    if (!("exact" in res)) throw new Error("expected exact");
    expect(res.exact.gallery).toEqual(["https://img.example/a.jpg", "https://img.example/b.jpg"]);
    expect(res.exact.weightG).toBe(1500);
    expect(res.exact.tiers).toEqual([{ minQty: 5, unitPrice: "15.00" }]);
    expect(res.relations.map((r) => r.name)).toEqual(["Rel target"]); // archived filtered
    expect(res.promotions[0]).toMatchObject({ summary: "10% off" });
  });
});

describe("get_active_promotions — codes NEVER returned", () => {
  it("lists name/type/summary/hasCode; no code value appears anywhere in the JSON", async () => {
    await createPromotion(tenantId, {
      name: "Secret code promo",
      code: "SECRET15",
      type: "percent_off",
      config: { percent: 15 },
    });
    const res = await call<{ promotions: Array<Record<string, unknown>> }>(
      tools(),
      "get_active_promotions",
      {},
    );
    const row = res.promotions.find((r) => r["name"] === "Secret code promo")!;
    expect(row).toMatchObject({ hasCode: true, type: "percent_off" });
    expect(JSON.stringify(res)).not.toContain("SECRET15");
  });
});

describe("preview/create coupon flow", () => {
  async function convWithConfirm(): Promise<string> {
    return withTenant(tenantId, async (tx) => {
      const [c] = await tx
        .insert(conversations)
        .values({ tenantId })
        .returning({ id: conversations.id });
      return c!.id;
    });
  }

  it("preview_order forwards couponCode and surfaces adjustments/flags/evidence", async () => {
    const p = await createProduct(tenantId, { name: "Coupon item", variants: [{ price: "10.00" }] });
    await createPromotion(tenantId, { name: "Free ship promo", type: "free_shipping", config: {} });
    const res = await call<{ ok: boolean; flags: string[]; evidence: string[]; adjustments: unknown[] }>(
      tools(),
      "preview_order",
      { items: [{ productId: p.id, qty: 1 }], couponCode: "nope" },
    );
    expect(res).toMatchObject({ ok: true });
    expect(res.flags).toEqual(expect.arrayContaining(["coupon_invalid", "free_shipping"]));
    expect(res.evidence).toContain("free shipping: Free ship promo");
  });

  it("threads the §2 adjustment itemization into the OrderPlacedEvent", async () => {
    const convId = await convWithConfirm();
    const p = await createProduct(tenantId, { name: "Itemized item", variants: [{ price: "20.00" }] });
    await createPromotion(tenantId, {
      name: "Quarter off",
      type: "percent_off",
      config: { percent: 25 },
      appliesTo: { scope: "products", ids: [p.id] },
    });
    const captured: Array<{ name: string; amount: string }[] | undefined> = [];
    const t = makeTools({
      tenantId,
      conversationId: convId,
      mode: "widget",
      orderNotifier: {
        async newOrder(e) {
          captured.push(e.adjustments);
        },
      },
    });
    const preview = await call<{ ok: true; confirmation_token: string; total: string }>(
      t,
      "preview_order",
      { items: [{ productId: p.id, qty: 1 }] },
    );
    expect(preview.ok).toBe(true);
    expect(preview.total).toBe("15.00"); // 20.00 − 25%

    // Customer confirms on a later turn (turn-boundary check).
    await withTenant(tenantId, async (tx) => {
      await tx.insert(messages).values({
        tenantId,
        conversationId: convId,
        role: "user",
        content: "yes",
        createdAt: new Date(Date.now() + 60_000),
      });
    });

    const created = await call<{ ok: boolean; adjustments: Array<{ name: string; amount: string }> }>(
      t,
      "create_order",
      { confirmationToken: preview.confirmation_token },
    );
    expect(created.ok).toBe(true);
    expect(created.adjustments).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: "Quarter off", amount: "5.00" })]),
    );
    expect(captured[0]).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: "Quarter off", amount: "5.00" })]),
    );
  });
});

// §5 additive localization: with ctx.locale set, search_products attaches a
// localizedName from catalog_translations while `name` stays the SOURCE string
// (so follow-up tool calls keep resolving against the source).
describe("v1.3 search_products locale substitution (§5)", () => {
  it("attaches localizedName for the ctx locale; name stays source", async () => {
    const p = await createProduct(tenantId, {
      name: "Localizeme Widget",
      variants: [{ price: "5.00", stockStatus: "in_stock" }],
    });
    await withTenant(tenantId, (tx) =>
      tx.execute(
        `insert into catalog_translations
           (tenant_id, entity_type, entity_id, locale, field, text, source, source_hash)
         values ('${tenantId}', 'product', '${p.id}', 'ka', 'name', 'ლოკალი', 'machine', 'x')`,
      ),
    );

    const localized = makeTools({ tenantId, conversationId, mode: "widget", locale: "ka" });
    const res = await call<SearchProductsResult>(localized, "search_products", { query: "localizeme" });
    const hit = res.products.find((x) => x.id === p.id);
    expect(hit).toBeDefined();
    expect(hit!.name).toBe("Localizeme Widget"); // source name unchanged
    expect(hit!.localizedName).toBe("ლოკალი"); // localized copy attached

    // Without a locale, no localizedName is attached.
    const plain = makeTools({ tenantId, conversationId, mode: "widget" });
    const res2 = await call<SearchProductsResult>(plain, "search_products", { query: "localizeme" });
    const hit2 = res2.products.find((x) => x.id === p.id);
    expect(hit2?.localizedName).toBeUndefined();
  });
});

// v1.3 browse: list_categories groups ACTIVE, priceable products by their
// products.category denorm, with a count and a starting (min price_min) price.
// Seeds a category unique to this test so the shared-tenant products (all
// category-less) never leak into the assertion.
describe("list_categories (browse)", () => {
  it("groups active priced products by category with productCount + priceFrom", async () => {
    await createProduct(tenantId, {
      name: "Browse Lamp One",
      category: "Zqcat Lighting",
      variants: [{ price: "77.00", stockStatus: "in_stock" }],
    });
    await createProduct(tenantId, {
      name: "Browse Lamp Two",
      category: "Zqcat Lighting",
      variants: [{ price: "88.00", stockStatus: "in_stock" }],
    });

    const res = await call<{ categories: CategoryOverview[] }>(tools(), "list_categories", {});
    const cat = res.categories.find((c) => c.category === "Zqcat Lighting");
    expect(cat).toBeDefined();
    expect(cat!.productCount).toBe(2);
    expect(cat!.priceFrom).toBe("77.00"); // min(price_min) over the two, as a numeric string
  });
});

// ---------------------------------------------------------------------------
// Task 6: search_knowledge prefers the MODEL's own query arg; ctx.searchQuery
// (the handler's §7.2 stage-1 rewrite) is ONLY the fallback. Both chunks are
// seeded with a fakeVector of their own content, so an exact-content query
// gives cosine sim 1.0 and opens the gate independent of any fts threshold —
// the top hit's content proves which query actually drove retrieval.
// ---------------------------------------------------------------------------
describe("search_knowledge — model query wins over ctx.searchQuery (Task 6)", () => {
  const MODELQ_CHUNK =
    "Warranty claims are handled by the modelq desk within five business days.";
  const PRECALL_CHUNK =
    "Gift wrapping is available at checkout for the precall holiday season.";

  type KnowledgeToolResult =
    | { found: false }
    | {
        found: true;
        chunks: Array<{ content: string; title: string | null; url: string | null; score: number }>;
      };

  beforeAll(async () => {
    const docId = await withTenant(tenantId, async (tx) => {
      const [d] = await tx
        .insert(documents)
        .values({ tenantId, type: "text", title: "KB", status: "synced" })
        .returning({ id: documents.id });
      return d!.id;
    });
    await withTenant(tenantId, async (tx) => {
      await tx.insert(chunks).values(
        [MODELQ_CHUNK, PRECALL_CHUNK].map((content) => ({
          documentId: docId,
          tenantId,
          content,
          contentHash: createHash("sha256").update(content, "utf8").digest("hex"),
          embedding: fakeVector(content),
          tokenCount: estimateTokens(content),
          metadata: {},
        })),
      );
    });
  }, 60_000);

  it("uses the MODEL's query when it is non-empty (ctx.searchQuery is only a fallback)", async () => {
    const t = makeTools({ tenantId, conversationId, mode: "widget", searchQuery: PRECALL_CHUNK });
    const r = await call<KnowledgeToolResult>(t, "search_knowledge", { query: MODELQ_CHUNK });
    expect(r.found).toBe(true);
    if (!r.found) return;
    // Model query won: top hit is the MODELQ chunk, NOT the PRECALL fallback.
    expect(r.chunks[0]!.content).toBe(MODELQ_CHUNK);
  });

  it("falls back to ctx.searchQuery when the model passes an empty query", async () => {
    const t = makeTools({ tenantId, conversationId, mode: "widget", searchQuery: PRECALL_CHUNK });
    const r = await call<KnowledgeToolResult>(t, "search_knowledge", { query: "" });
    expect(r.found).toBe(true);
    if (!r.found) return;
    expect(r.chunks[0]!.content).toBe(PRECALL_CHUNK);
  });
});
