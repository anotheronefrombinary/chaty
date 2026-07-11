/**
 * DB-backed entitlement tests (SPEC §11.5). Throwaway tenants in the dev `chaty`
 * DB (DATABASE_URL, RLS-bound chaty_app), cleaned up via the tenants FK cascade
 * — same pattern as the billing service tests. Per-tenant scoped: no global
 * reads, so nothing here can interfere with other suites.
 */
import { closePools, getAppDb, products, tenants, withTenant } from "@chaty/db";
import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { drizzleOperators } from "../products/operators";
import {
  channelFeature,
  checkEntitlement,
  checkWithinLimit,
  countCatalogConnections,
  countChannels,
  countProducts,
  countTeamSeats,
  getTenantPlan,
  getTenantPlanState,
  integrationFeature,
} from "./index";

const db = getAppDb();
const createdTenantIds: string[] = [];

/** Insert a throwaway tenant on the given plan (default 'trial' via the column default). */
async function makeTenant(plan?: string): Promise<string> {
  const suffix = randomUUID();
  const [row] = await db
    .insert(tenants)
    .values({
      name: "Entitlement Test",
      slug: `ent-${suffix}`,
      publicKey: `pk_test_ent_${suffix}`,
      settings: { currency: "usd" },
      ...(plan ? { plan } : {}),
    })
    .returning({ id: tenants.id });
  createdTenantIds.push(row!.id);
  return row!.id;
}

afterAll(async () => {
  if (createdTenantIds.length > 0) {
    const { inArray } = drizzleOperators();
    await db.delete(tenants).where(inArray(tenants.id, createdTenantIds));
  }
  await closePools();
});

describe("checkEntitlement (§11.5)", () => {
  it("reads the tenant's plan from the DB and gates features accordingly", async () => {
    const tenantId = await makeTenant(); // trial

    const widget = await checkEntitlement(tenantId, channelFeature("widget"));
    expect(widget).toEqual({ allowed: true, plan: "trial" });

    const whatsapp = await checkEntitlement(tenantId, channelFeature("whatsapp"));
    expect(whatsapp.allowed).toBe(false);
    expect(whatsapp.plan).toBe("trial");
    expect(whatsapp.reason).toContain("whatsapp");

    expect((await checkEntitlement(tenantId, integrationFeature("woocommerce"))).allowed).toBe(false);
    expect((await checkEntitlement(tenantId, "playground")).allowed).toBe(true);
    expect((await checkEntitlement(tenantId, "inbox")).allowed).toBe(false);
  });

  it("a pro tenant unlocks the gated features", async () => {
    const tenantId = await makeTenant("pro");
    expect((await checkEntitlement(tenantId, channelFeature("instagram"))).allowed).toBe(true);
    expect((await checkEntitlement(tenantId, integrationFeature("cscart"))).allowed).toBe(true);
    expect((await checkEntitlement(tenantId, "inbox")).allowed).toBe(true);
    expect(await getTenantPlan(tenantId)).toBe("pro");
  });
});

describe("checkWithinLimit (§11.5)", () => {
  it("allows one more only while current < limit (create gate)", async () => {
    const tenantId = await makeTenant(); // trial maxProducts=50
    const at49 = await checkWithinLimit(tenantId, "maxProducts", 49);
    expect(at49).toEqual({ allowed: true, limit: 50, current: 49, plan: "trial" });

    const at50 = await checkWithinLimit(tenantId, "maxProducts", 50);
    expect(at50.allowed).toBe(false);
    expect(at50.limit).toBe(50);
    expect(at50.current).toBe(50);
    expect(at50.reason).toContain("maxProducts");
  });

  it("a 0-limit (trial catalog connections) always denies", async () => {
    const tenantId = await makeTenant(); // trial maxCatalogConnections=0
    const res = await checkWithinLimit(tenantId, "maxCatalogConnections");
    expect(res.limit).toBe(0);
    expect(res.current).toBe(0);
    expect(res.allowed).toBe(false);
  });

  it("uses the default counter (real COUNT) when none is passed", async () => {
    const tenantId = await makeTenant(); // trial
    expect(await countProducts(tenantId)).toBe(0);
    expect(await countChannels(tenantId)).toBe(0);
    expect(await countCatalogConnections(tenantId)).toBe(0);
    expect(await countTeamSeats(tenantId)).toBe(0);

    const before = await checkWithinLimit(tenantId, "maxProducts");
    expect(before.current).toBe(0);
    expect(before.allowed).toBe(true);

    // Insert one product; the default counter must see it.
    await withTenant(tenantId, (tx) =>
      tx.insert(products).values({ tenantId, name: "Widget", currency: "usd" }),
    );
    expect(await countProducts(tenantId)).toBe(1);
    expect((await checkWithinLimit(tenantId, "maxProducts")).current).toBe(1);
  });
});

describe("getTenantPlanState (§11.5)", () => {
  it("surfaces the plan/subscription columns with a resolved config", async () => {
    const tenantId = await makeTenant(); // trial, fresh
    const state = await getTenantPlanState(tenantId);
    expect(state.plan).toBe("trial");
    expect(state.subscriptionStatus).toBe("active"); // column default
    expect(state.subscriptionId).toBeNull();
    expect(state.allowanceGrantedPeriod).toBeNull();
    expect(state.planPeriodEnd).toBeNull();
    expect(state.config.id).toBe("trial");
  });
});
