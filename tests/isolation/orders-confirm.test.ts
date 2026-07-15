/**
 * SECURITY: the create_order confirmation token is single-use and tenant-bound
 * (SPEC §11.3 / audit M4). This exercises the REAL two-phase order flow end to
 * end against chaty_test through the sanctioned @chaty/core services — no HTTP,
 * no model — so the replay + cross-tenant-binding guarantees are proven at the
 * layer that enforces them (previewOrder mints + persists the nonce row;
 * confirmOrder verifies + consumes it in one transaction).
 *
 * The invariants under test:
 *   1. REPLAY-PROOF: a token that placed an order cannot place a second one — the
 *      atomic `UPDATE ... WHERE consumed_at IS NULL RETURNING` gate makes the
 *      second confirmOrder a no-op that answers `already_used`. A looping /
 *      retried model can never duplicate the order.
 *   2. TENANT-BOUND: a token minted for tenant A's conversation is rejected under
 *      tenant B (staff of one store can never confirm another store's order) and
 *      under any other conversation of A — the HMAC payload's {tenantId,
 *      conversationId} binding is checked before any DB work (→ invalid_token).
 *
 * Unlike the withGuc probes in rls.test.ts, confirmOrder's withTenant COMMITS, so
 * this seeds a DEDICATED product/variant + conversation for tenant A (as
 * chaty_admin); the one committed order + consumed token are inert to every other
 * suite (extra own-tenant rows never break an isolation probe). The product is
 * dedicated on purpose: rls.test.ts commits a *fixture* variant onto the shared
 * seeded product (making its option resolution ambiguous), and test-file order is
 * not guaranteed — so this suite must own a single-variant product it fully
 * controls rather than lean on the pristine shared seed.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { adminPool, closeHelperPools } from "./helpers.js";
import { TENANT_A, TENANT_B } from "./fixtures.js";
import { confirmOrder, previewOrder } from "@chaty/core";
import { closePools } from "@chaty/db";

/** A dedicated single-variant product of tenant A, owned by this test. */
let productId: string;
/** A fresh conversation of tenant A, dedicated to this test (chaty_admin seed). */
let convId: string;
/** A second conversation of A, for the wrong-conversation binding probe. */
let otherConvId: string;

async function seedConversation(tenantId: string, endUserId: string): Promise<string> {
  const id = randomUUID();
  await adminPool().query(
    `insert into conversations (id, tenant_id, end_user_id, channel, status)
     values ($1, $2, $3, 'widget', 'ai')`,
    [id, tenantId, endUserId],
  );
  return id;
}

/**
 * A dedicated simple product with exactly ONE in-stock variant (empty options),
 * so preview resolves it unambiguously regardless of what fixtures other suites
 * commit onto the shared seeded product.
 */
async function seedSingleVariantProduct(tenantId: string): Promise<string> {
  const pid = randomUUID();
  await adminPool().query(
    `insert into products (id, tenant_id, name, description, product_type, currency, price_min, price_max)
     values ($1, $2, 'Confirm-flow product', 'dedicated to orders-confirm', 'simple', 'USD', '10.00', '10.00')`,
    [pid, tenantId],
  );
  await adminPool().query(
    `insert into product_variants (id, product_id, tenant_id, price, currency, stock_status, stock_qty)
     values ($1, $2, $3, '10.00', 'USD', 'in_stock', 5)`,
    [randomUUID(), pid, tenantId],
  );
  return pid;
}

/**
 * Insert a customer message dated AFTER `t` so confirmOrder's turn-boundary
 * check (a user message must post-date the preview) passes. `now() + 10s` clears
 * the token row's created_at with margin while staying well inside its 30-min TTL.
 */
async function seedLaterUserMessage(
  tenantId: string,
  conversationId: string,
): Promise<void> {
  await adminPool().query(
    `insert into messages (id, tenant_id, conversation_id, role, content, created_at)
     values ($1, $2, $3, 'user', 'yes, place the order', now() + interval '10 seconds')`,
    [randomUUID(), tenantId, conversationId],
  );
}

beforeAll(async () => {
  productId = await seedSingleVariantProduct(TENANT_A.tenantId);
  convId = await seedConversation(TENANT_A.tenantId, TENANT_A.endUserId);
  otherConvId = await seedConversation(TENANT_A.tenantId, TENANT_A.endUserId);
});

afterAll(async () => {
  await closePools(); // @chaty/db app pool (previewOrder/confirmOrder)
  await closeHelperPools();
});

describe("order confirmation token: replay-proof + tenant-bound (SPEC §11.3 / audit M4)", () => {
  /** The token minted for A's dedicated conversation — reused across probes. */
  let token: string;

  it("previewOrder mints a single-use confirmation token for A", async () => {
    const preview = await previewOrder(TENANT_A.tenantId, convId, {
      items: [{ productId, qty: 1 }],
    });
    expect(preview.ok, JSON.stringify(preview)).toBe(true);
    if (!preview.ok) return; // narrow for TS
    // setup.ts seeds a store-wide auto-apply 10% percent_off promo per tenant
    // (scope 'all', no code), so the §2 engine discounts this 10.00 line to 9.00
    // in preview AND confirm — the token's payload hash binds that same total.
    expect(preview.total).toBe("9.00");
    expect(preview.currency).toBe(TENANT_A.currency);
    token = preview.confirmationToken;
    expect(token.split(".")).toHaveLength(2); // base64url(payload).base64url(sig)

    // The turn-boundary "explicit yes" arrives a turn later.
    await seedLaterUserMessage(TENANT_A.tenantId, convId);
  });

  it("A's token is rejected under tenant B — a token binds to exactly one tenant", async () => {
    // Cross-tenant binding is checked BEFORE any DB work, so this consumes
    // nothing: the token is still live for A's own confirm below.
    const asB = await confirmOrder(TENANT_B.tenantId, convId, token);
    expect(asB.ok).toBe(false);
    if (!asB.ok) expect(asB.reason).toBe("invalid_token");
  });

  it("A's token is rejected on a DIFFERENT conversation of A (per-conversation binding)", async () => {
    const wrongConv = await confirmOrder(TENANT_A.tenantId, otherConvId, token);
    expect(wrongConv.ok).toBe(false);
    if (!wrongConv.ok) expect(wrongConv.reason).toBe("invalid_token");
  });

  it("the first create_order for the bound tenant+conversation succeeds", async () => {
    const first = await confirmOrder(TENANT_A.tenantId, convId, token);
    expect(first.ok, JSON.stringify(first)).toBe(true);
    if (first.ok) {
      expect(first.status).toBe("new");
      expect(first.total).toBe("9.00"); // store-wide seed promo, see preview probe

      expect(first.orderId).toMatch(/^[0-9a-f-]{36}$/);
    }
  });

  it("REPLAY: the same token cannot place a second order → already_used", async () => {
    const replay = await confirmOrder(TENANT_A.tenantId, convId, token);
    expect(replay.ok, "a consumed token must never place another order").toBe(false);
    if (!replay.ok) expect(replay.reason).toBe("already_used");
  });

  it("exactly ONE order was written for the consumed token (DB truth, cross-checked as chaty_admin)", async () => {
    // Belt-and-suspenders beyond the return values: the conversation has exactly
    // one order despite four confirm attempts (2 binding-rejected, 1 ok, 1 replay).
    const res = await adminPool().query<{ n: string }>(
      `select count(*)::int as n from orders where tenant_id = $1 and conversation_id = $2`,
      [TENANT_A.tenantId, convId],
    );
    expect(Number(res.rows[0]?.n)).toBe(1);
  });
});
