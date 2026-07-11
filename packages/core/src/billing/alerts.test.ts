/**
 * §5.5 low-credit threshold alert — the 10%-remaining crossing.
 * Pure crossing logic + the DB-backed baseline read. Throwaway tenant, cleaned
 * up via the tenants FK cascade.
 */
import { closePools, creditLedger, getAppDb, tenants, withTenant } from "@chaty/db";
import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { drizzleOperators } from "../products/operators";
import {
  crossedLowCreditThreshold,
  getLowCreditBaseline,
  lowCreditThreshold,
  lowCreditThresholdCrossed,
} from "./alerts";

const db = getAppDb();
const createdTenantIds: string[] = [];

afterAll(async () => {
  if (createdTenantIds.length > 0) {
    const { inArray } = drizzleOperators();
    await db.delete(tenants).where(inArray(tenants.id, createdTenantIds));
  }
  await closePools();
});

async function makeTenant(balance: number): Promise<string> {
  const suffix = randomUUID();
  const [t] = await db
    .insert(tenants)
    .values({
      name: "Alerts Test",
      slug: `bill-alerts-${suffix}`,
      publicKey: `pk_test_alerts_${suffix}`,
      creditBalance: balance,
      settings: { currency: "usd" },
    })
    .returning({ id: tenants.id });
  createdTenantIds.push(t!.id);
  return t!.id;
}

describe("lowCreditThreshold + lowCreditThresholdCrossed (pure)", () => {
  it("threshold is floor(10% of baseline); 0 disables", () => {
    expect(lowCreditThreshold(500)).toBe(50);
    expect(lowCreditThreshold(2000)).toBe(200);
    expect(lowCreditThreshold(19)).toBe(1);
    expect(lowCreditThreshold(0)).toBe(0);
    expect(lowCreditThreshold(-5)).toBe(0);
  });

  it("fires EXACTLY once — on the reservation that crosses below the mark", () => {
    // baseline 500 → threshold 50. The crossing reply lands at 49.
    expect(lowCreditThresholdCrossed(51, 500)).toBe(false); // above the mark
    expect(lowCreditThresholdCrossed(50, 500)).toBe(false); // AT the mark, not below
    expect(lowCreditThresholdCrossed(49, 500)).toBe(true); // crosses below
    expect(lowCreditThresholdCrossed(48, 500)).toBe(false); // already below (no re-fire)
    expect(lowCreditThresholdCrossed(0, 500)).toBe(false); // zero handled by kind:'zero'
  });

  it("never fires without a baseline", () => {
    expect(lowCreditThresholdCrossed(3, 0)).toBe(false);
  });
});

describe("getLowCreditBaseline (DB)", () => {
  it("is the most recent positive purchase/allowance grant", async () => {
    const tenantId = await makeTenant(100);
    await withTenant(tenantId, async (tx) => {
      await tx.insert(creditLedger).values([
        { tenantId, delta: 500, reason: "purchase", ref: `cs_${randomUUID()}` },
        // a later, larger allowance (adjustment) — becomes the baseline
        { tenantId, delta: 2000, reason: "adjustment", ref: `allowance:2027-07` },
        // consumption + a negative correction must NOT count as a baseline
        { tenantId, delta: -1, reason: "ai_reply", ref: randomUUID() },
        { tenantId, delta: -50, reason: "adjustment", ref: `correction-${randomUUID()}` },
      ]);
    });
    expect(await getLowCreditBaseline(tenantId)).toBe(2000);
  });

  it("returns 0 for a tenant that was never topped up", async () => {
    const tenantId = await makeTenant(0);
    expect(await getLowCreditBaseline(tenantId)).toBe(0);
  });
});

describe("crossedLowCreditThreshold (DB, end to end)", () => {
  it("fires only at the crossing balance for the tenant's baseline", async () => {
    const tenantId = await makeTenant(0);
    await withTenant(tenantId, async (tx) => {
      await tx
        .insert(creditLedger)
        .values({ tenantId, delta: 2000, reason: "purchase", ref: `cs_${randomUUID()}` });
    });
    // baseline 2000 → threshold 200.
    expect(await crossedLowCreditThreshold(tenantId, 201)).toBe(false);
    expect(await crossedLowCreditThreshold(tenantId, 200)).toBe(false);
    expect(await crossedLowCreditThreshold(tenantId, 199)).toBe(true);
    expect(await crossedLowCreditThreshold(tenantId, 198)).toBe(false);
    expect(await crossedLowCreditThreshold(tenantId, 0)).toBe(false);
  });
});
