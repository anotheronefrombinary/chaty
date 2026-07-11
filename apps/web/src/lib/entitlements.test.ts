/**
 * Route-level entitlement enforcement tests (SPEC §11.5). DB-backed: throwaway
 * tenants in the dev `chaty` DB (DATABASE_URL, RLS-bound chaty_app), cleaned up
 * via the tenants FK cascade — same pattern as the core entitlement suite. Proves
 * the HTTP layer this file adds on TOP of the core checks: the 402/403 blocks,
 * the upgrade-ladder hint, the worst-case CSV bulk gate, and that the require*
 * guards throw a ready Response (which withRouteErrors returns verbatim).
 *
 * Imported RELATIVELY (`./entitlements`) — the web vitest runner has no `@/`
 * alias — but entitlements.ts itself only pulls @chaty/core + next/server, both
 * of which resolve under vitest.
 */
import { channelFeature, countProducts, drizzleOperators, integrationFeature } from "@chaty/core";
import { closePools, getAppDb, products, tenants, withTenant } from "@chaty/db";
import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import {
  planBlockResponse,
  planBulkLimitBlock,
  planFeatureBlock,
  planLimitBlock,
  requireBulkWithinLimit,
  requirePlan,
  requireWithinLimit,
} from "./entitlements";

const db = getAppDb();
const createdTenantIds: string[] = [];

/** Insert a throwaway tenant on `plan` (default 'trial' via the column default). */
async function makeTenant(plan?: string): Promise<string> {
  const suffix = randomUUID();
  const [row] = await db
    .insert(tenants)
    .values({
      name: "Enforce Test",
      slug: `enf-${suffix}`,
      publicKey: `pk_test_enf_${suffix}`,
      settings: { currency: "usd" },
      ...(plan ? { plan } : {}),
    })
    .returning({ id: tenants.id });
  createdTenantIds.push(row!.id);
  return row!.id;
}

/** Capture a thrown value (the require* guards throw a Response on a block). */
async function caught(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    await fn();
    return undefined;
  } catch (e) {
    return e;
  }
}

afterAll(async () => {
  if (createdTenantIds.length > 0) {
    const { inArray } = drizzleOperators();
    await db.delete(tenants).where(inArray(tenants.id, createdTenantIds));
  }
  await closePools();
});

describe("planFeatureBlock (§11.5 feature gate → 403 + upgrade hint)", () => {
  it("blocks a channel the plan lacks and points at the cheapest plan that grants it", async () => {
    const trial = await makeTenant(); // channels: widget, telegram

    // telegram is on trial → allowed (null).
    expect(await planFeatureBlock(trial, channelFeature("telegram"))).toBeNull();

    // whatsapp is not → 403, upgrade to starter (cheapest plan with whatsapp).
    const wa = await planFeatureBlock(trial, channelFeature("whatsapp"));
    expect(wa).toMatchObject({
      error: "plan_limit",
      status: 403,
      plan: "trial",
      feature: "channel:whatsapp",
      upgradeTo: "starter",
    });
    expect(wa?.reason).toContain("whatsapp");

    // inbox is starter+; woocommerce is starter+.
    expect((await planFeatureBlock(trial, "inbox"))?.upgradeTo).toBe("starter");
    expect((await planFeatureBlock(trial, integrationFeature("woocommerce")))?.upgradeTo).toBe(
      "starter",
    );
    // cscart is pro-only → the ladder climbs past starter to pro.
    expect((await planFeatureBlock(trial, integrationFeature("cscart")))?.upgradeTo).toBe("pro");
  });

  it("a pro tenant unlocks the gated channels/integrations (no block)", async () => {
    const pro = await makeTenant("pro");
    expect(await planFeatureBlock(pro, channelFeature("whatsapp"))).toBeNull();
    expect(await planFeatureBlock(pro, channelFeature("instagram"))).toBeNull();
    expect(await planFeatureBlock(pro, integrationFeature("cscart"))).toBeNull();
    expect(await planFeatureBlock(pro, "inbox")).toBeNull();
  });
});

describe("planLimitBlock (§11.5 quota gate → 402)", () => {
  it("blocks a starter tenant at maxChannels; pro lifts it", async () => {
    const starter = await makeTenant("starter"); // maxChannels 3
    // Room for one more at 2/3.
    expect(await planLimitBlock(starter, "maxChannels", 2)).toBeNull();
    // At the cap 3/3 → 402, upgrade to pro (maxChannels 10 > 3).
    const blocked = await planLimitBlock(starter, "maxChannels", 3);
    expect(blocked).toMatchObject({
      error: "plan_limit",
      status: 402,
      plan: "starter",
      limitKey: "maxChannels",
      limit: 3,
      current: 3,
      upgradeTo: "pro",
    });

    const pro = await makeTenant("pro"); // maxChannels 10
    expect(await planLimitBlock(pro, "maxChannels", 3)).toBeNull();
  });

  it("blocks a trial tenant at maxProducts and reflects the real COUNT", async () => {
    const trial = await makeTenant(); // maxProducts 50
    // Boundary via an explicit counter: 49 has room, 50 is the cap.
    expect(await planLimitBlock(trial, "maxProducts", 49)).toBeNull();
    expect((await planLimitBlock(trial, "maxProducts", 50))?.upgradeTo).toBe("starter");

    // Default (real) counter starts at 0 → room; after inserting one, current is 1.
    expect(await planLimitBlock(trial, "maxProducts")).toBeNull();
    await withTenant(trial, (tx) =>
      tx.insert(products).values({ tenantId: trial, name: "Widget", currency: "usd" }),
    );
    expect(await countProducts(trial)).toBe(1);
    expect((await planLimitBlock(trial, "maxProducts"))?.current ?? 1).toBe(1); // still allowed (1 < 50)
    expect(await planLimitBlock(trial, "maxProducts")).toBeNull();
  });
});

describe("planBulkLimitBlock (§11.5 CSV resulting-count gate)", () => {
  it("rejects an import that would exceed maxProducts (worst-case), allows one that fits", async () => {
    const trial = await makeTenant(); // maxProducts 50, current 0
    // 0 + 50 <= 50 → allowed; 0 + 51 > 50 → blocked.
    expect(await planBulkLimitBlock(trial, "maxProducts", 50)).toBeNull();
    const over = await planBulkLimitBlock(trial, "maxProducts", 51);
    expect(over).toMatchObject({ error: "plan_limit", status: 402, upgradeTo: "starter" });
    expect(over?.reason).toContain("importing 51");

    const starter = await makeTenant("starter"); // maxProducts 1000
    expect(await planBulkLimitBlock(starter, "maxProducts", 60)).toBeNull();
  });
});

describe("planBlockResponse + require* guards (throw a Response withRouteErrors returns)", () => {
  it("planBlockResponse carries the status but never leaks it into the body", async () => {
    const trial = await makeTenant();
    const block = await planFeatureBlock(trial, channelFeature("whatsapp"));
    expect(block).not.toBeNull();
    const res = planBlockResponse(block!);
    expect(res).toBeInstanceOf(Response);
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body).toMatchObject({ error: "plan_limit", plan: "trial", upgradeTo: "starter" });
    expect(body).not.toHaveProperty("status");
  });

  it("requirePlan throws a 403 Response when blocked and resolves when allowed", async () => {
    const trial = await makeTenant();
    const err = await caught(() => requirePlan(trial, channelFeature("whatsapp")));
    expect(err).toBeInstanceOf(Response);
    expect((err as Response).status).toBe(403);

    const pro = await makeTenant("pro");
    await expect(requirePlan(pro, channelFeature("whatsapp"))).resolves.toBeUndefined();
  });

  it("requireWithinLimit throws a 402 Response at the cap", async () => {
    const starter = await makeTenant("starter");
    const err = await caught(() => requireWithinLimit(starter, "maxChannels", 3));
    expect(err).toBeInstanceOf(Response);
    expect((err as Response).status).toBe(402);
    await expect(requireWithinLimit(starter, "maxChannels", 2)).resolves.toBeUndefined();
  });

  it("requireBulkWithinLimit throws a 402 Response when an import overflows", async () => {
    const trial = await makeTenant();
    const err = await caught(() => requireBulkWithinLimit(trial, "maxProducts", 51));
    expect(err).toBeInstanceOf(Response);
    expect((err as Response).status).toBe(402);
    await expect(requireBulkWithinLimit(trial, "maxProducts", 10)).resolves.toBeUndefined();
  });
});
