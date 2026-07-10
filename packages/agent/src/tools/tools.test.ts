/**
 * §4 tool suite — DB-backed, against the dev Postgres (RLS-bound chaty_app),
 * with a throwaway tenant removed via the tenants FK cascade in afterAll.
 * Exercises the customer-facing search_products EXISTS guard, the
 * get_product_details full-coverage rule, the fact tools, and the handoff write.
 */
import { closePools, conversations, messages, orders, getAppDb, tenants, withTenant } from "@chaty/db";
import { createProduct, drizzleOperators, updateProduct, upsertBusinessFact } from "@chaty/core";
import { randomUUID } from "node:crypto";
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
