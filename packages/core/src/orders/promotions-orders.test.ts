/**
 * v1.3 §2/§4/§8 — promotions + coupon + quantity rules + product-type gates +
 * backorder resolution woven into the two-phase order flow (preview → confirm).
 *
 * DB-backed against the local RLS-bound Postgres (chaty_app); a throwaway tenant
 * per file, torn down via the tenants FK cascade. Proves: lines are priced by
 * effectiveUnitPrice (sale/tier), coupons apply case-insensitively, adjustments
 * + the post-adjustment total flow through preview AND confirm identically
 * (shared priceAndPromote), qty/type gates surface as structured issues, and the
 * confirm money path holds exactly one pool connection per order (no nested
 * acquire under load).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  closePools,
  conversations,
  getAppDb,
  messages,
  tenants,
  withTenant,
} from "@chaty/db";
import { randomUUID } from "node:crypto";
import { createProduct, type ProductWithVariants } from "../products/service";
import { createCategory } from "../taxonomy/categories";
import { createPromotion } from "../pricing/promotions";
import { drizzleOperators } from "../products/operators";
import { previewOrder } from "./preview";
import { confirmOrder } from "./confirm";

const db = getAppDb();

/** Throwaway tenant with a default currency so product writes can stamp it. */
async function makeTenant(): Promise<string> {
  const suffix = randomUUID();
  const [row] = await db
    .insert(tenants)
    .values({
      name: "Promo Orders Test Shop",
      slug: `promo-orders-${suffix}`,
      publicKey: `pk_test_promo_orders_${suffix}`,
      settings: { currency: "usd" },
    })
    .returning({ id: tenants.id });
  return row!.id;
}

async function makeConversation(tenantId: string): Promise<string> {
  return withTenant(tenantId, async (tx) => {
    const [c] = await tx
      .insert(conversations)
      .values({ tenantId })
      .returning({ id: conversations.id });
    return c!.id;
  });
}

/**
 * Insert a user message dated in the future so it strictly post-dates every
 * confirm-token row created by earlier previews — satisfying the §11.3 turn
 * boundary for every outstanding token in one shot.
 */
async function insertUserMessage(tenantId: string, conversationId: string): Promise<void> {
  await withTenant(tenantId, async (tx) => {
    await tx.insert(messages).values({
      tenantId,
      conversationId,
      role: "user",
      content: "yes place it",
      createdAt: new Date(Date.now() + 60_000),
    });
  });
}

/** The product's stamped variant currency (tenant default, e.g. "USD"). */
async function getProductCurrency(p: ProductWithVariants): Promise<string> {
  return p.variants[0]!.currency;
}

let tenantId = "";
let conversationId = "";
beforeAll(async () => {
  tenantId = await makeTenant();
  conversationId = await makeConversation(tenantId);
}, 60_000);
afterAll(async () => {
  const { eq } = drizzleOperators();
  await db.delete(tenants).where(eq(tenants.id, tenantId));
  await closePools();
});

describe("preview_order with promotions (§2/§4)", () => {
  it("lines priced by effectiveUnitPrice; coupon applies; adjustments + post-adjustment total returned", async () => {
    const p = await createProduct(tenantId, {
      name: "Promo tee",
      variants: [{ price: "50.00", salePrice: "40.00" }], // open sale window
    });
    await createPromotion(tenantId, {
      name: "TEN off", code: "TEN", type: "percent_off", config: { percent: 10 },
    });
    const res = await previewOrder(tenantId, conversationId, {
      items: [{ productId: p.id, qty: 2 }],
      couponCode: "ten", // case-insensitive
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.lines[0]!.unitPrice).toBe("40.00");       // effective, not base
    expect(res.adjustments).toHaveLength(1);
    expect(res.adjustments[0]!.amount).toBe("8.00");     // 10% of 80.00
    expect(res.total).toBe("72.00");                      // POST-adjustment
    expect(res.couponCode).toBe("TEN");
  });

  it("invalid coupon → coupon_invalid flag, preview still succeeds", async () => {
    const p = await createProduct(tenantId, { name: "Plain item", variants: [{ price: "10.00" }] });
    const res = await previewOrder(tenantId, conversationId, {
      items: [{ productId: p.id, qty: 1 }], couponCode: "NOPE",
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.flags).toContain("coupon_invalid");
    expect(res.total).toBe("10.00");
  });
});

describe("quantity rules + product-type gates (§4 — flags, not silent clamps)", () => {
  it("min/max/step/sold_individually violations are structured issues", async () => {
    const p = await createProduct(tenantId, {
      name: "Ruled item", minOrderQty: 2, maxOrderQty: 6, qtyStep: 2,
      variants: [{ price: "5.00" }],
    });
    const tooFew = await previewOrder(tenantId, conversationId, {
      items: [{ productId: p.id, qty: 1 }],
    });
    expect(tooFew).toMatchObject({ ok: false });
    if (tooFew.ok || !("issues" in tooFew)) throw new Error("expected issues");
    expect(tooFew.issues[0]).toMatchObject({ reason: "min_qty", limit: 2 });

    const offStep = await previewOrder(tenantId, conversationId, {
      items: [{ productId: p.id, qty: 3 }],
    });
    if (offStep.ok || !("issues" in offStep)) throw new Error("expected issues");
    expect(offStep.issues[0]).toMatchObject({ reason: "qty_step", step: 2 });

    const solo = await createProduct(tenantId, {
      name: "Solo item", soldIndividually: true, variants: [{ price: "5.00" }],
    });
    const two = await previewOrder(tenantId, conversationId, {
      items: [{ productId: solo.id, qty: 2 }],
    });
    if (two.ok || !("issues" in two)) throw new Error("expected issues");
    expect(two.issues[0]).toMatchObject({ reason: "sold_individually" });
  });

  it("external product → external_product issue + store URL; grouped parent → grouped_product + members", async () => {
    const ext = await createProduct(tenantId, {
      name: "Affiliate thing", productType: "external",
      externalUrl: "https://partner.example/buy", variants: [{ price: "9.00" }],
    });
    const extRes = await previewOrder(tenantId, conversationId, {
      items: [{ productId: ext.id, qty: 1 }],
    });
    if (extRes.ok || !("issues" in extRes)) throw new Error("expected issues");
    expect(extRes.issues[0]).toMatchObject({
      reason: "external_product", storeUrl: "https://partner.example/buy",
    });

    const member = await createProduct(tenantId, { name: "Member A", variants: [{ price: "3.00" }] });
    const parent = await createProduct(tenantId, {
      name: "Grouped parent", variants: [{ price: "3.00" }],
      relations: [{ relatedProductId: member.id, relation: "grouped_child" }],
    });
    const gRes = await previewOrder(tenantId, conversationId, {
      items: [{ productId: parent.id, qty: 1 }],
    });
    if (gRes.ok || !("issues" in gRes)) throw new Error("expected issues");
    expect(gRes.issues[0]!.reason).toBe("grouped_product");
    expect(gRes.issues[0]!.members).toEqual([{ id: member.id, name: "Member A" }]);
  });

  it("backorder resolution: variant policy ?? tenant setting; effective allow admits with a backorder flag", async () => {
    const p = await createProduct(tenantId, {
      name: "Backorder item",
      variants: [{ price: "5.00", stockQty: 0, backorderPolicy: "allow" }],
    });
    const allowed = await previewOrder(tenantId, conversationId, {
      items: [{ productId: p.id, qty: 1 }],
    });
    expect(allowed.ok).toBe(true); // variant-level allow overrides tenant deny
    if (allowed.ok) expect(allowed.flags).toContain("backorder");

    const q = await createProduct(tenantId, {
      name: "Deny item", variants: [{ price: "5.00", stockQty: 0 }], // NULL policy
    });
    const denied = await previewOrder(tenantId, conversationId, {
      items: [{ productId: q.id, qty: 1 }],
    });
    // tenant allow_backorders unset → NULL inherits 'deny' → rejected as today
    expect(denied).toMatchObject({ ok: false });
  });
});

describe("confirm persists adjustments + coupon; totals consistent (§8)", () => {
  it("create_order writes adjustments/coupon_code and a post-adjustment total equal to preview's", async () => {
    const p = await createProduct(tenantId, { name: "Confirm promo", variants: [{ price: "30.00" }] });
    await createPromotion(tenantId, {
      name: "Cart five", type: "cart_amount",
      config: { amount: "5.00", currency: (await getProductCurrency(p)) },
    });
    const preview = await previewOrder(tenantId, conversationId, {
      items: [{ productId: p.id, qty: 1 }],
    });
    if (!preview.ok) throw new Error("preview failed");
    expect(preview.total).toBe("25.00");

    await insertUserMessage(tenantId, conversationId); // turn boundary
    const confirmed = await confirmOrder(tenantId, conversationId, preview.confirmationToken);
    expect(confirmed.ok).toBe(true);
    if (!confirmed.ok) return;
    expect(confirmed.total).toBe("25.00");
    // the confirm ok-result carries the adjustments that feed OrderPlacedEvent (§2)
    expect(confirmed.adjustments).toHaveLength(1);
    await withTenant(tenantId, async (tx) => {
      const row = await tx.execute(
        `select total, coupon_code, adjustments from orders where id = '${confirmed.orderId}'`,
      );
      expect(row.rows[0]).toMatchObject({ total: "25.00", coupon_code: null });
      expect((row.rows[0] as { adjustments: unknown[] }).adjustments).toHaveLength(1);
    });
  });

  it("≥ DB_POOL_MAX+2 concurrent confirmOrder calls all settle without a connection timeout (tx-threaded, no nested acquire)", async () => {
    const N = 12; // DB_POOL_MAX defaults to 10 — left at default on purpose
    const tokens: string[] = [];
    for (let i = 0; i < N; i++) {
      const p = await createProduct(tenantId, { name: `Concurrent item ${i}`, variants: [{ price: "10.00" }] });
      const preview = await previewOrder(tenantId, conversationId, { items: [{ productId: p.id, qty: 1 }] });
      if (!preview.ok) throw new Error("preview failed");
      tokens.push(preview.confirmationToken);
    }
    // One later user message satisfies every token's turn boundary.
    await insertUserMessage(tenantId, conversationId);
    const results = await Promise.allSettled(
      tokens.map((t) => confirmOrder(tenantId, conversationId, t)),
    );
    // The invariant: NO call rejects with a pool connection-timeout — the old
    // nested-acquire design (loadActivePromotions' own withTenant inside the
    // confirm tx) throws after connectionTimeoutMillis under this load; the
    // threaded priceAndPromote holds exactly one connection per order.
    for (const r of results) {
      if (r.status === "rejected") {
        expect(String(r.reason)).not.toMatch(/connection|timeout/i);
      }
    }
    expect(results.every((r) => r.status === "fulfilled")).toBe(true);
  }, 30_000);
});

describe("bxgy category scope descendant-expansion (§2 loader wiring)", () => {
  it("a bxgy promo scoped to a PARENT category applies to a product linked only to the CHILD", async () => {
    const parent = await createCategory(tenantId, { name: "BxgyParent" });
    const child = await createCategory(tenantId, { name: "BxgyChild", parentId: parent.id });
    const p = await createProduct(tenantId, {
      name: "Bxgy child-only item",
      categoryIds: [child.id], // linked ONLY to the child
      variants: [{ price: "10.00" }],
    });
    await createPromotion(tenantId, {
      name: "Buy 2 get 1 (parent-scoped)",
      type: "bxgy",
      config: {
        buyQty: 2, buyScope: { scope: "categories", ids: [parent.id] },
        getQty: 1, getScope: { scope: "categories", ids: [parent.id] }, getPercent: 100,
      },
    });
    const res = await previewOrder(tenantId, conversationId, {
      items: [{ productId: p.id, qty: 3 }],
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    // 3 units, buy 2 / get 1 at 100% → one unit discounted — proves the loader
    // expanded the parent scope into config.getScope.ids that the engine reads.
    expect(res.adjustments.some((a) => a.type === "bxgy")).toBe(true);
  });
});
