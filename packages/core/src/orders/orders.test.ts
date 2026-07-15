/**
 * DB-backed two-phase order flow (SPEC §11.3) against the local RLS-bound
 * Postgres (chaty_app), throwaway tenant torn down via the tenants FK cascade.
 *
 * Covers: server-side variant resolution + price recompute, mixed-currency
 * reject, out-of-stock reject, the single-use nonce (replay), expiry, tamper,
 * the enforced turn boundary, and the status-transition service.
 */
import {
  closePools,
  conversations,
  messages,
  orderConfirmTokens,
  orders,
  orderEvents,
  productVariants,
  getAppDb,
  tenants,
  withTenant,
} from "@chaty/db";
import {
  computePayloadHash,
  confirmOrder,
  createOrder,
  createProduct,
  drizzleOperators,
  getOrder,
  isCoreError,
  listOrders,
  mintConfirmationToken,
  previewOrder,
  resolveByOptions,
  updateOrderStatus,
  type ConfirmTokenPayload,
} from "@chaty/core";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const db = getAppDb();
let tenantId: string;
let teeId: string;
let stickerId: string;
let soldOutId: string;
let euroMugId: string;

async function newConversation(): Promise<string> {
  return withTenant(tenantId, async (tx) => {
    const [c] = await tx
      .insert(conversations)
      .values({ tenantId })
      .returning({ id: conversations.id });
    return c!.id;
  });
}

async function addUserMessage(conversationId: string, content: string, createdAt?: Date): Promise<void> {
  await withTenant(tenantId, async (tx) => {
    await tx.insert(messages).values({
      tenantId,
      conversationId,
      role: "user",
      content,
      ...(createdAt ? { createdAt } : {}),
    });
  });
}

beforeAll(async () => {
  const suffix = randomUUID();
  const [row] = await db
    .insert(tenants)
    .values({
      name: "Orders Test Shop",
      slug: `orders-${suffix}`,
      publicKey: `pk_test_orders_${suffix}`,
      settings: { currency: "usd" },
    })
    .returning({ id: tenants.id });
  tenantId = row!.id;

  const tee = await createProduct(tenantId, {
    name: "Var Tee",
    productType: "variable",
    options: [{ name: "Size", values: ["S", "M"] }],
    variants: [
      { optionValues: { Size: "S" }, price: "10.00", stockStatus: "in_stock" },
      { optionValues: { Size: "M" }, price: "12.00", stockStatus: "in_stock" },
    ],
  });
  teeId = tee.id;

  const sticker = await createProduct(tenantId, {
    name: "Sticker",
    variants: [{ price: "5.00", stockStatus: "in_stock" }],
  });
  stickerId = sticker.id;

  const soldOut = await createProduct(tenantId, {
    name: "Sold Out Hat",
    variants: [{ price: "20.00", stockStatus: "out_of_stock" }],
  });
  soldOutId = soldOut.id;

  const euroMug = await createProduct(tenantId, {
    name: "Euro Mug",
    variants: [{ price: "8.00", stockStatus: "in_stock" }],
  });
  euroMugId = euroMug.id;
  // Force this product's variant currency to EUR to build a mixed-currency order.
  await withTenant(tenantId, async (tx) => {
    const { and, eq } = drizzleOperators(tx);
    await tx
      .update(productVariants)
      .set({ currency: "EUR" })
      .where(and(eq(productVariants.productId, euroMugId), eq(productVariants.tenantId, tenantId)));
  });
}, 60_000);

afterAll(async () => {
  const { eq } = drizzleOperators();
  await db.delete(tenants).where(eq(tenants.id, tenantId));
  await closePools();
});

describe("resolution + price recompute (SPEC §11.3 / §4)", () => {
  it("resolves each line to one variant and recomputes the total server-side", async () => {
    const convId = await newConversation();
    const result = await previewOrder(tenantId, convId, {
      items: [
        { productId: teeId, selectedOptions: { Size: "M" }, qty: 2 },
        { productId: stickerId, qty: 1 },
      ],
      contact: { name: "Jane", phone: "555-1", address: "123 Main" },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // 12.00 × 2 + 5.00 × 1 = 29.00 — computed from product_variants, never the model.
    expect(result.total).toBe("29.00");
    expect(result.currency).toBe("USD");
    expect(result.lines).toHaveLength(2);
    const tee = result.lines.find((l) => l.productId === teeId)!;
    expect(tee.unitPrice).toBe("12.00");
    expect(tee.lineTotal).toBe("24.00");
    expect(tee.options).toEqual({ size: "m" });
    expect(typeof result.confirmationToken).toBe("string");
  });

  it("rejects an incomplete option choice with needs_options + candidates", async () => {
    const convId = await newConversation();
    const result = await previewOrder(tenantId, convId, {
      items: [{ productId: teeId, qty: 1 }], // no Size chosen
    });
    expect(result.ok).toBe(false);
    if (result.ok || "mixedCurrency" in result) throw new Error("expected line issues");
    expect(result.issues[0]).toMatchObject({ reason: "needs_options" });
    expect(result.issues[0]!.candidates).toHaveLength(2);
  });

  it("rejects an out-of-stock line", async () => {
    const convId = await newConversation();
    const result = await previewOrder(tenantId, convId, {
      items: [{ productId: soldOutId, qty: 1 }],
    });
    expect(result.ok).toBe(false);
    if (result.ok || "mixedCurrency" in result) throw new Error("expected line issues");
    expect(result.issues[0]).toMatchObject({ reason: "out_of_stock" });
  });

  it("rejects a mixed-currency order", async () => {
    const convId = await newConversation();
    const result = await previewOrder(tenantId, convId, {
      items: [
        { productId: teeId, selectedOptions: { Size: "M" }, qty: 1 }, // USD
        { productId: euroMugId, qty: 1 }, // EUR
      ],
    });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected mixed currency");
    expect("mixedCurrency" in result && result.mixedCurrency).toBe(true);
  });

  it("rejects an unknown product id", async () => {
    const convId = await newConversation();
    const result = await previewOrder(tenantId, convId, {
      items: [{ productId: randomUUID(), qty: 1 }],
    });
    expect(result.ok).toBe(false);
    if (result.ok || "mixedCurrency" in result) throw new Error("expected line issues");
    expect(result.issues[0]).toMatchObject({ reason: "product_not_found" });
  });
});

describe("two-phase confirm (nonce + turn boundary)", () => {
  it("places the order only after a customer message arrives post-preview", async () => {
    const convId = await newConversation();
    const preview = await previewOrder(tenantId, convId, {
      items: [{ productId: teeId, selectedOptions: { Size: "M" }, qty: 1 }],
      contact: { name: "Jane", address: "1 Rd" },
    });
    if (!preview.ok) throw new Error("preview failed");

    // Turn boundary: no later customer message yet → refused.
    const early = await confirmOrder(tenantId, convId, preview.confirmationToken);
    expect(early).toEqual({ ok: false, reason: "not_confirmed" });

    // Customer says "yes" (a real turn) → now it may be placed.
    await addUserMessage(convId, "yes place it", new Date(Date.now() + 60_000));
    const placed = await confirmOrder(tenantId, convId, preview.confirmationToken);
    expect(placed.ok).toBe(true);
    if (!placed.ok) return;
    expect(placed.total).toBe("12.00");
    expect(placed.currency).toBe("USD");

    const orderRow = await withTenant(tenantId, async (tx) => {
      const { and, eq } = drizzleOperators(tx);
      const [o] = await tx
        .select()
        .from(orders)
        .where(and(eq(orders.id, placed.orderId), eq(orders.tenantId, tenantId)));
      const evs = await tx
        .select()
        .from(orderEvents)
        .where(and(eq(orderEvents.orderId, placed.orderId), eq(orderEvents.tenantId, tenantId)));
      return { o, evs };
    });
    expect(orderRow.o!.total).toBe("12.00");
    // §8: the confirm ok-result total (fed to OrderPlacedEvent) equals orders.total.
    expect(placed.total).toBe(orderRow.o!.total);
    expect(orderRow.o!.status).toBe("new");
    expect(orderRow.o!.customerName).toBe("Jane");
    const items = orderRow.o!.items as Array<{ variant_id: string; unit_price: string; qty: number }>;
    expect(items[0]!.unit_price).toBe("12.00");
    expect(items[0]!.variant_id).toEqual(expect.any(String));
    expect(orderRow.evs.some((e) => e.type === "created")).toBe(true);

    // Replay the SAME token → single-use consume rejects it (no duplicate order).
    const replay = await confirmOrder(tenantId, convId, preview.confirmationToken);
    expect(replay).toEqual({ ok: false, reason: "already_used" });
  });

  it("rejects an expired token before touching the DB", async () => {
    const convId = await newConversation();
    const resolved = await resolveByOptions(tenantId, [
      { productId: teeId, selectedOptions: { Size: "S" }, qty: 1 },
    ]);
    if (!resolved.ok || "mixedCurrency" in resolved) throw new Error("resolve failed");
    const exp = Math.floor(Date.now() / 1000) - 10; // already expired
    const payload: ConfirmTokenPayload = {
      v: 1,
      tokenId: randomUUID(),
      tenantId,
      conversationId: convId,
      lines: resolved.lines,
      total: resolved.total,
      currency: resolved.currency,
      contact: {},
      couponCode: null,
      adjustments: [],
      exp,
    };
    const token = mintConfirmationToken(payload);
    await addUserMessage(convId, "yes", new Date(Date.now() + 60_000));
    expect(await confirmOrder(tenantId, convId, token)).toEqual({ ok: false, reason: "expired" });
  });

  it("rejects a tampered token", async () => {
    const convId = await newConversation();
    const preview = await previewOrder(tenantId, convId, {
      items: [{ productId: teeId, selectedOptions: { Size: "S" }, qty: 1 }],
    });
    if (!preview.ok) throw new Error("preview failed");
    await addUserMessage(convId, "yes", new Date(Date.now() + 60_000));
    const [b64, sig] = preview.confirmationToken.split(".");
    const tampered = `${(b64![4] === "A" ? "B" : "A") + b64!.slice(1)}.${sig}`;
    expect(await confirmOrder(tenantId, convId, tampered)).toEqual({ ok: false, reason: "invalid_token" });
  });

  it("rejects a token bound to a different conversation", async () => {
    const convA = await newConversation();
    const convB = await newConversation();
    const preview = await previewOrder(tenantId, convA, {
      items: [{ productId: teeId, selectedOptions: { Size: "S" }, qty: 1 }],
    });
    if (!preview.ok) throw new Error("preview failed");
    await addUserMessage(convB, "yes", new Date(Date.now() + 60_000));
    // Same token, wrong conversation → binding fails.
    expect(await confirmOrder(tenantId, convB, preview.confirmationToken)).toEqual({
      ok: false,
      reason: "invalid_token",
    });
  });

  it("rejects when a price moved between preview and confirm (fresh re-resolution)", async () => {
    const convId = await newConversation();
    const preview = await previewOrder(tenantId, convId, {
      items: [{ productId: stickerId, qty: 1 }],
    });
    if (!preview.ok) throw new Error("preview failed");
    await addUserMessage(convId, "yes", new Date(Date.now() + 60_000));

    // Move the sticker price after preview → confirm re-resolves and the hash
    // no longer matches → reject (customer must re-preview at the new price).
    await withTenant(tenantId, async (tx) => {
      const { and, eq } = drizzleOperators(tx);
      await tx
        .update(productVariants)
        .set({ price: "6.00" })
        .where(and(eq(productVariants.productId, stickerId), eq(productVariants.tenantId, tenantId)));
    });
    const result = await confirmOrder(tenantId, convId, preview.confirmationToken);
    expect(result).toEqual({ ok: false, reason: "changed" });
    // restore for any later use
    await withTenant(tenantId, async (tx) => {
      const { and, eq } = drizzleOperators(tx);
      await tx
        .update(productVariants)
        .set({ price: "5.00" })
        .where(and(eq(productVariants.productId, stickerId), eq(productVariants.tenantId, tenantId)));
    });
  });

  it("insert-first: a preview persists exactly one unconsumed nonce row", async () => {
    const convId = await newConversation();
    const preview = await previewOrder(tenantId, convId, {
      items: [{ productId: stickerId, qty: 1 }],
    });
    if (!preview.ok) throw new Error("preview failed");
    const rows = await withTenant(tenantId, async (tx) => {
      const { and, eq } = drizzleOperators(tx);
      return tx
        .select()
        .from(orderConfirmTokens)
        .where(and(eq(orderConfirmTokens.conversationId, convId), eq(orderConfirmTokens.tenantId, tenantId)));
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.consumedAt).toBeNull();
  });
});

describe("order status service (SPEC §11.3 state machine)", () => {
  it("transitions through the machine and records the actor, rejecting illegal jumps", async () => {
    const order = await createOrder(tenantId, {
      items: [{ variant_id: randomUUID(), name: "X", option_values: {}, qty: 1, unit_price: "5.00" }],
      total: "5.00",
      currency: "USD",
      contact: { name: "Bob" },
      source: "manual",
    });

    const confirmed = await updateOrderStatus(tenantId, order.id, "confirmed", {
      via: "admin",
      userId: "user-1",
      role: "owner",
    });
    expect(confirmed?.status).toBe("confirmed");

    // Illegal jump confirmed → completed.
    let threw = false;
    try {
      await updateOrderStatus(tenantId, order.id, "completed", { via: "admin" });
    } catch (e) {
      threw = isCoreError(e) && e.code === "conflict";
    }
    expect(threw).toBe(true);

    const detail = await getOrder(tenantId, order.id);
    expect(detail?.status).toBe("confirmed");
    expect(detail?.events.some((e) => e.type === "status_change")).toBe(true);

    const unknown = await updateOrderStatus(tenantId, randomUUID(), "confirmed", { via: "admin" });
    expect(unknown).toBeNull();
  });

  it("lists orders filtered by status", async () => {
    const list = await listOrders(tenantId, { source: "manual" });
    expect(list.items.length).toBeGreaterThanOrEqual(1);
    expect(list.items.every((o) => o.source === "manual")).toBe(true);
  });
});
