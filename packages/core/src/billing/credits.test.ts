/**
 * DB-backed grant tests (SPEC §5.2). Run against the dev `chaty` database
 * (DATABASE_URL, RLS-bound chaty_app) with throwaway tenants, cleaned up via the
 * tenants FK cascade — same pattern as the products service tests. No Stripe.
 */
import { closePools, creditLedger, getAppDb, tenants, withTenant } from "@chaty/db";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { drizzleOperators } from "../products/operators";
import { grantAdjustment, grantCredits } from "./credits";

const db = getAppDb();
const createdTenantIds: string[] = [];

async function makeTenant(creditBalance = 0): Promise<string> {
  const suffix = randomUUID();
  const [row] = await db
    .insert(tenants)
    .values({
      name: "Billing Credits Test",
      slug: `bill-credits-${suffix}`,
      publicKey: `pk_test_bill_credits_${suffix}`,
      creditBalance,
      settings: { currency: "usd" },
    })
    .returning({ id: tenants.id });
  createdTenantIds.push(row!.id);
  return row!.id;
}

async function purchaseRowCount(tenantId: string, ref: string): Promise<number> {
  return withTenant(tenantId, async (tx) => {
    const { and, eq } = drizzleOperators();
    const rows = await tx
      .select({ id: creditLedger.id })
      .from(creditLedger)
      .where(and(eq(creditLedger.tenantId, tenantId), eq(creditLedger.ref, ref), eq(creditLedger.reason, "purchase")));
    return rows.length;
  });
}

afterAll(async () => {
  if (createdTenantIds.length > 0) {
    const { inArray } = drizzleOperators();
    await db.delete(tenants).where(inArray(tenants.id, createdTenantIds));
  }
  await closePools();
});

describe("grantCredits idempotency (§5.2)", () => {
  it("a repeated purchase ref credits exactly once", async () => {
    const tenantId = await makeTenant(0);
    const ref = `cs_test_${randomUUID()}`;

    const first = await grantCredits(tenantId, { delta: 500, reason: "purchase", ref });
    expect(first.granted).toBe(true);
    expect(first.balance).toBe(500);
    expect(first.applied).toBe(500);

    const second = await grantCredits(tenantId, { delta: 500, reason: "purchase", ref });
    expect(second.granted).toBe(false); // idempotent no-op
    expect(second.balance).toBe(500); // balance did NOT move again
    expect(second.applied).toBe(0);

    // Exactly one purchase ledger row for the ref, and the cached balance == 500.
    expect(await purchaseRowCount(tenantId, ref)).toBe(1);
    const [t] = await db.select({ b: tenants.creditBalance }).from(tenants).where(
      drizzleOperators().eq(tenants.id, tenantId),
    );
    expect(t!.b).toBe(500);
  });

  it("distinct purchase refs accumulate", async () => {
    const tenantId = await makeTenant(0);
    const a = await grantCredits(tenantId, { delta: 500, reason: "purchase", ref: `cs_${randomUUID()}` });
    const b = await grantCredits(tenantId, { delta: 2000, reason: "purchase", ref: `cs_${randomUUID()}` });
    expect(a.granted).toBe(true);
    expect(b.granted).toBe(true);
    expect(b.balance).toBe(2500);
  });

  it("grantAdjustment credits without a purchase-ref conflict and is not deduped", async () => {
    const tenantId = await makeTenant(100);
    const first = await grantAdjustment(tenantId, { delta: 50 });
    const second = await grantAdjustment(tenantId, { delta: 50 });
    expect(first.granted).toBe(true);
    expect(second.granted).toBe(true); // adjustments are not deduped
    expect(second.balance).toBe(200);
  });

  it("a negative delta (refund/expiry) decrements the cached balance", async () => {
    const tenantId = await makeTenant(0);
    await grantCredits(tenantId, { delta: 500, reason: "purchase", ref: `cs_${randomUUID()}` });
    const expiry = await grantCredits(tenantId, { delta: -120, reason: "expiry", ref: `exp_${randomUUID()}` });
    expect(expiry.granted).toBe(true);
    expect(expiry.balance).toBe(380);
  });

  it("rejects a zero delta at the boundary", async () => {
    const tenantId = await makeTenant(0);
    await expect(grantCredits(tenantId, { delta: 0, reason: "adjustment" })).rejects.toThrow();
  });
});
