/**
 * Plan dashboard route-logic tests (SPEC §11.5 / §15.2) against a live DB with
 * throwaway tenants. Proves: buildPlanStatus reports the tenant's plan with LIVE
 * usage-vs-limit counts (RLS-scoped, plan read server-side) + the full plan
 * catalog for the comparison grid; an over-cap resource surfaces as at/over its
 * limit (the upgrade-CTA trigger); and requestPlanChange is gateway-agnostic —
 * gateway_pending "contact us" when none is wired, a hosted-checkout redirect
 * once a gateway with createCheckout lands. It never self-serves a paid change.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  catalogConnections,
  getAppDb,
  tenantMembers,
  tenants,
  user as userTable,
  withTenant,
} from "@chaty/db";
import { drizzleOperators, type SubscriptionGateway } from "@chaty/core";
import {
  buildPlanStatus,
  GATEWAY_PENDING_MESSAGE,
  requestPlanChange,
  resolveCheckoutGateway,
} from "./_lib";

const createdUserIds: string[] = [];
const createdTenantIds: string[] = [];

async function createUser(): Promise<string> {
  const suffix = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
  const id = `u_${suffix}`;
  await getAppDb()
    .insert(userTable)
    .values({ id, name: `PL ${suffix}`, email: `${suffix}@example.test` });
  createdUserIds.push(id);
  return id;
}

async function createTenant(userId: string): Promise<string> {
  const suffix = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
  const [row] = await getAppDb()
    .insert(tenants)
    .values({ name: `PL ${suffix}`, slug: `pl-test-${suffix}`, publicKey: `pk_test_pl_${suffix}`, settings: {} })
    .returning({ id: tenants.id });
  const tenantId = row!.id;
  createdTenantIds.push(tenantId);
  await withTenant(tenantId, (tx) =>
    tx.insert(tenantMembers).values({ tenantId, userId, role: "owner" }),
  );
  return tenantId;
}

let tenantId: string;
beforeAll(async () => {
  tenantId = await createTenant(await createUser());
});

afterAll(async () => {
  const { sql } = drizzleOperators();
  const db = getAppDb();
  for (const id of createdTenantIds) await db.execute(sql`delete from tenants where id = ${id}`);
  for (const id of createdUserIds) await db.execute(sql`delete from "user" where id = ${id}`);
  await import("@chaty/db").then((m) => m.closePools());
});

describe("buildPlanStatus — plan + usage vs limits", () => {
  it("reports the default trial plan with live usage and the full catalog", async () => {
    const status = await buildPlanStatus(tenantId, {} as NodeJS.ProcessEnv);

    expect(status.current.plan).toBe("trial");
    expect(status.current.planLabel).toBe("Trial");
    expect(status.current.subscriptionStatus).toBe("active");
    expect(status.current.monthlyAllowance).toBeGreaterThan(0);

    // Usage carries all four limit meters, keyed and capped from the plan config.
    const keys = status.current.usage.map((u) => u.key).sort();
    expect(keys).toEqual([
      "maxCatalogConnections",
      "maxChannels",
      "maxProducts",
      "maxTeamSeats",
    ]);

    const byKey = Object.fromEntries(status.current.usage.map((u) => [u.key, u]));
    // A fresh trial tenant: no channels/products, one owner seat (== the cap).
    expect(byKey.maxChannels).toMatchObject({ current: 0, limit: 1 });
    expect(byKey.maxProducts).toMatchObject({ current: 0, limit: 50 });
    expect(byKey.maxTeamSeats).toMatchObject({ current: 1, limit: 1 });

    // The comparison catalog is present, ladder-ordered, serialized to plain JSON.
    expect(status.plans.map((p) => p.id)).toEqual(["trial", "starter", "pro"]);
    const pro = status.plans.find((p) => p.id === "pro")!;
    expect(pro.priceCents).toBeGreaterThan(0);
    expect(Array.isArray(pro.channels)).toBe(true);

    // No gateway on this box → the Upgrade CTA is "contact us", not a redirect.
    expect(status.gateway.checkoutAvailable).toBe(false);
  });

  it("surfaces an over-limit resource (the upgrade-CTA trigger)", async () => {
    // Trial's maxCatalogConnections is 0, so a single store connection is over cap.
    await withTenant(tenantId, (tx) =>
      tx.insert(catalogConnections).values({
        tenantId,
        platform: "woocommerce",
        credentials: "v1:fake-cipher" as unknown as string,
      }),
    );

    const status = await buildPlanStatus(tenantId, {} as NodeJS.ProcessEnv);
    const catalog = status.current.usage.find((u) => u.key === "maxCatalogConnections")!;
    expect(catalog.current).toBe(1);
    expect(catalog.limit).toBe(0);
    expect(catalog.current > catalog.limit).toBe(true); // over cap → flagged in the UI
  });
});

describe("requestPlanChange — gateway-agnostic", () => {
  it("returns gateway_pending 'contact us' when no gateway is wired", async () => {
    expect(resolveCheckoutGateway({} as NodeJS.ProcessEnv)).toBeNull();

    const result = await requestPlanChange(tenantId, "pro", null);
    expect(result).toEqual({
      status: "gateway_pending",
      message: GATEWAY_PENDING_MESSAGE,
      requestedPlan: "pro",
    });
  });

  it("redirects to a hosted checkout when a gateway with createCheckout exists", async () => {
    let seenTenant: string | undefined;
    let seenPlan: string | undefined;
    const gateway: SubscriptionGateway = {
      id: "fake",
      createCheckout: async (tenant, planId) => {
        seenTenant = tenant.id;
        seenPlan = planId;
        return { url: "https://pay.example/checkout/xyz" };
      },
    };

    const result = await requestPlanChange(tenantId, "starter", gateway);
    expect(result).toEqual({ status: "redirect", url: "https://pay.example/checkout/xyz" });
    // The gateway got the real tenant row + the requested plan (server-derived).
    expect(seenTenant).toBe(tenantId);
    expect(seenPlan).toBe("starter");
  });
});
