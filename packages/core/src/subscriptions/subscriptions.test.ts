/**
 * DB-backed subscription tests (SPEC §11.5). Throwaway tenants in the dev
 * `chaty` DB (DATABASE_URL, RLS-bound chaty_app), cleaned up via the tenants FK
 * cascade (plan_events + credit_ledger cascade too). Per-tenant scoped — this
 * suite never calls the GLOBAL grantAllowancesDue sweep (it would touch other
 * tenants); the sweep is a thin loop over the grantMonthlyAllowance path tested
 * here.
 */
import { closePools, getAppDb, planEvents, tenants, withTenant } from "@chaty/db";
import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { drizzleOperators } from "../products/operators";
import { PLANS } from "../plans/config";
import { currentPeriod, grantMonthlyAllowance } from "./allowance";
import { manualGateway, setTenantPlan } from "./manual";

const db = getAppDb();
const createdTenantIds: string[] = [];

async function makeTenant(): Promise<string> {
  const suffix = randomUUID();
  const [row] = await db
    .insert(tenants)
    .values({
      name: "Subscription Test",
      slug: `sub-${suffix}`,
      publicKey: `pk_test_sub_${suffix}`,
      settings: { currency: "usd" },
    })
    .returning({ id: tenants.id });
  createdTenantIds.push(row!.id);
  return row!.id;
}

async function planEventCount(tenantId: string): Promise<number> {
  return withTenant(tenantId, async (tx) => {
    const { eq } = drizzleOperators();
    const rows = await tx
      .select({ id: planEvents.id })
      .from(planEvents)
      .where(eq(planEvents.tenantId, tenantId));
    return rows.length;
  });
}

async function readTenant(tenantId: string) {
  const { eq } = drizzleOperators();
  const [row] = await db
    .select({
      plan: tenants.plan,
      status: tenants.subscriptionStatus,
      balance: tenants.creditBalance,
      marker: tenants.allowanceGrantedPeriod,
      periodEnd: tenants.planPeriodEnd,
    })
    .from(tenants)
    .where(eq(tenants.id, tenantId));
  return row!;
}

afterAll(async () => {
  if (createdTenantIds.length > 0) {
    const { inArray } = drizzleOperators();
    await db.delete(tenants).where(inArray(tenants.id, createdTenantIds));
  }
  await closePools();
});

describe("setTenantPlan (§11.5)", () => {
  it("moves the plan, audits it, resets the period, and grants the new allowance", async () => {
    const tenantId = await makeTenant(); // trial by default
    const result = await setTenantPlan(tenantId, "pro", "iso-admin-1", "pilot upgrade");

    expect(result.changed).toBe(true);
    expect(result.fromPlan).toBe("trial");
    expect(result.toPlan).toBe("pro");
    expect(result.tenant.plan).toBe("pro");
    expect(result.tenant.subscriptionStatus).toBe("active");
    expect(result.tenant.planPeriodEnd).not.toBeNull();

    // The allowance for the new plan landed immediately.
    expect(result.allowance?.granted).toBe(true);
    expect(result.allowance?.credits).toBe(PLANS.pro.monthlyCreditAllowance);

    const row = await readTenant(tenantId);
    expect(row.plan).toBe("pro");
    expect(Number(row.balance)).toBe(PLANS.pro.monthlyCreditAllowance);
    // The grant claimed the current period (idempotency marker set).
    expect(row.marker).toBe(currentPeriod());

    // Exactly one audit row: trial -> pro.
    expect(await planEventCount(tenantId)).toBe(1);
  });

  it("ManualGateway.setPlan delegates to setTenantPlan (no charge)", async () => {
    const tenantId = await makeTenant();
    const result = await manualGateway.setPlan(tenantId, "starter", "iso-admin-2");
    expect(result.tenant.plan).toBe("starter");
    expect(result.tenant.subscriptionId).toBeNull(); // pilots carry no charge
  });
});

describe("grantMonthlyAllowance idempotency + eligibility (§11.5)", () => {
  it("grants once per calendar month; a repeat in the same period is a no-op", async () => {
    const tenantId = await makeTenant();
    // Pilot to starter WITHOUT the auto-grant so we drive the grant explicitly.
    await setTenantPlan(tenantId, "starter", "iso-admin", "setup", {
      grantAllowance: false,
    });

    const first = await grantMonthlyAllowance(tenantId);
    expect(first.granted).toBe(true);
    expect(first.credits).toBe(PLANS.starter.monthlyCreditAllowance);
    expect(first.balance).toBe(PLANS.starter.monthlyCreditAllowance);

    const second = await grantMonthlyAllowance(tenantId);
    expect(second.granted).toBe(false);
    expect(second.reason).toBe("already_granted");
    expect(second.balance).toBe(PLANS.starter.monthlyCreditAllowance); // unchanged

    // A different calendar month grants again (recurring monthly allowance).
    const nextMonth = new Date(Date.now() + 40 * 86_400_000);
    const later = await grantMonthlyAllowance(tenantId, { now: nextMonth });
    expect(later.granted).toBe(true);
    expect(later.balance).toBe(2 * PLANS.starter.monthlyCreditAllowance);
  });

  it("skips a canceled subscription", async () => {
    const tenantId = await makeTenant();
    await setTenantPlan(tenantId, "pro", "iso-admin", "test", {
      subscriptionStatus: "canceled",
      grantAllowance: false,
    });
    const res = await grantMonthlyAllowance(tenantId);
    expect(res.granted).toBe(false);
    expect(res.reason).toBe("subscription_inactive");
    expect(res.balance).toBe(0);
  });

  it("skips an expired trial", async () => {
    const tenantId = await makeTenant();
    const past = new Date(Date.now() - 86_400_000);
    await setTenantPlan(tenantId, "trial", "iso-admin", "test", {
      subscriptionStatus: "trialing",
      periodEnd: past,
      grantAllowance: false,
    });
    const res = await grantMonthlyAllowance(tenantId);
    expect(res.granted).toBe(false);
    expect(res.reason).toBe("trial_expired");
  });
});
