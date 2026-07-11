/**
 * HTTP-level isolation matrix for the PHASE-4 subscription-plan ACCESS layer
 * (SPEC §11.5 — plans gate features/limits ON TOP of the prepaid credit meter ·
 * §15.2 Billing plan management · §15.4 platform plan management). The companion
 * of http.test.ts (admin CRUD), http-channels.test.ts (channels/catalog), and
 * http-platform.test.ts (the god-mode console); THIS file owns the isolation
 * proof for entitlement ENFORCEMENT and plan-change AUTHZ.
 *
 * Everything goes through the REAL stack booted on :3100 against chaty_test:
 * better-auth signup → session cookies → the entitlement middleware
 * (@/lib/entitlements → @chaty/core checkEntitlement/checkWithinLimit) →
 * withTenant/RLS. The model runs KEYLESS (MODEL_PROVIDER=mock) like every sibling
 * suite; plans never touch the model.
 *
 * The rules under test (from the brief):
 *   1. ENTITLEMENT is SERVER-SIDE and UNBYPASSABLE. The enforcement reads the
 *      tenant's plan from `tenants.plan` (the DB), NEVER a client-sent value:
 *        - a FEATURE the plan doesn't include (a channel / integration) → 403
 *          plan_limit, no matter what the request body claims;
 *        - a NUMERIC cap that's reached → 402 plan_limit;
 *        - a client that smuggles `plan:'pro'` in the body is ignored — the gate
 *          still fires off the DB plan;
 *        - moving the tenant UP a plan (server-side) LIFTS the block.
 *   2. PLAN CHANGE is PRIVILEGED. POST /api/platform/plan is platform-admin only:
 *      a normal tenant user (even naming a valid foreign tenant id) and anon both
 *      get a plain 404 (no existence oracle), and B cannot change A's plan —
 *      A's plan is provably untouched. An admin CAN set a plan (positive control),
 *      which appends the plan_events audit row; an unknown tenant id is the SAME
 *      404 as forbidden.
 *   3. /api/admin/plan is TENANT-SCOPED — each cookie reads only its OWN plan +
 *      its own RLS-scoped usage; the owner-initiated change route is gateway-gated
 *      (no self-serve paid set) so a change request can't silently move a plan.
 *
 * The plan is driven two ways on purpose: a direct `UPDATE tenants.plan` (as
 * chaty_admin — tenants is the RLS-exempt root) sets deterministic entitlement
 * scenarios without the credit side effects of a real grant, and the platform
 * route itself is exercised for the authz block. Both prove the same thing: the
 * enforcement decision comes from the DB, never the client.
 *
 * Fast-skip: CHATY_SKIP_HTTP=1 skips the whole (server-backed) matrix — the
 * route-inventory guards that cover these routes live in http.test.ts /
 * http-platform.test.ts / http-chat.test.ts and run without a server. Tagged
 * describe.sequential: later blocks consume state (tenants, admin id, plans,
 * seeded rows) created by earlier ones.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  api,
  CookieJar,
  startWebServer,
  type ApiResponse,
  type WebServer,
} from "./http-helpers.js";
import { adminPool } from "./helpers.js";
import { encryptCredential } from "@chaty/core";

const SKIP_HTTP = process.env["CHATY_SKIP_HTTP"] === "1";
const httpDescribe = SKIP_HTTP ? describe.skip : describe.sequential;

/** Valid-but-nonexistent uuid for the unknown-tenant probe. */
const FALLBACK_UUID = "00000000-0000-4000-8000-000000000000";

// --- per-run actors (unique emails: watch-mode re-runs must not collide) ---
const runNonce = randomUUID().slice(0, 8);
const PASSWORD = "correct-horse-battery";
/** Tenant A owner — the tenant whose entitlements are enforced/lifted. */
const jarA = new CookieJar();
/** Tenant B owner — a normal user, the "cannot change A / cannot see A's plan" control. */
const jarB = new CookieJar();
/** A platform admin (no tenant — platform-admin identity is pre-tenant). */
const jarAdmin = new CookieJar();
const emailA = `plans-a-${runNonce}@isolation.test`;
const emailB = `plans-b-${runNonce}@isolation.test`;
const adminEmail = `plans-admin-${runNonce}@isolation.test`;

// --- state produced by earlier blocks, consumed by later ones ---
let tenantAId: string | undefined;
let tenantBId: string | undefined;
let adminUserId: string | undefined;

// --- tiny unknown-body accessors (route responses are untyped JSON) ---
const rec = (v: unknown): Record<string, unknown> =>
  typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
const errorCode = (res: { body: unknown }): unknown => rec(res.body)["error"];
const tenantOf = (res: { body: unknown }): Record<string, unknown> => rec(rec(res.body)["tenant"]);
const currentOf = (res: { body: unknown }): Record<string, unknown> => rec(rec(res.body)["current"]);
const itemsOf = (res: { body: unknown }): Record<string, unknown>[] => {
  const items = rec(res.body)["items"];
  return Array.isArray(items) ? items.map(rec) : [];
};
/** One usage row ({ key, current, limit }) from GET /api/admin/plan by limit key. */
const usageFor = (res: { body: unknown }, key: string): Record<string, unknown> | undefined => {
  const usage = currentOf(res)["usage"];
  const arr = Array.isArray(usage) ? usage.map(rec) : [];
  return arr.find((u) => u["key"] === key);
};

// --- chaty_admin probes (bypass RLS): seed the admin, set plans, read audit ---
async function userIdByEmail(email: string): Promise<string> {
  const res = await adminPool().query<{ id: string }>(
    `select id from "user" where lower(email) = lower($1) limit 1`,
    [email],
  );
  const id = res.rows[0]?.id;
  if (!id) throw new Error(`http-plans: no "user" row for ${email}`);
  return id;
}
/** The founder-bootstrap path (README.md): a direct insert into platform_admins. */
async function grantPlatformAdmin(userId: string): Promise<void> {
  await adminPool().query(
    `insert into platform_admins (user_id) values ($1) on conflict (user_id) do nothing`,
    [userId],
  );
}
/**
 * Set a tenant's plan directly as chaty_admin. `tenants` is the RLS-exempt root,
 * so this is a sanctioned superuser write — it drives a deterministic entitlement
 * scenario WITHOUT the monthly-allowance credit side effect a real set carries,
 * and (crucially) proves the enforcement reads `tenants.plan` from the DB, since
 * nothing but this column changed. It writes NO plan_events row (only the
 * privileged setTenantPlan path does), which lets the authz block below assert a
 * clean 0→1 audit delta.
 */
async function setPlanDirect(tenantId: string, plan: string): Promise<void> {
  await adminPool().query(`update tenants set plan = $2 where id = $1`, [tenantId, plan]);
}
async function readPlanDirect(tenantId: string): Promise<string | undefined> {
  const res = await adminPool().query<{ plan: string }>(
    `select plan from tenants where id = $1`,
    [tenantId],
  );
  return res.rows[0]?.plan;
}
async function planEventCount(tenantId: string): Promise<number> {
  const res = await adminPool().query<{ n: number }>(
    `select count(*)::int as n from plan_events where tenant_id = $1`,
    [tenantId],
  );
  return Number(res.rows[0]?.n ?? -1);
}
async function latestPlanEvent(
  tenantId: string,
): Promise<{ from_plan: string | null; to_plan: string; actor: string } | undefined> {
  const res = await adminPool().query<{ from_plan: string | null; to_plan: string; actor: string }>(
    `select from_plan, to_plan, actor from plan_events
      where tenant_id = $1 order by created_at desc, id desc limit 1`,
    [tenantId],
  );
  return res.rows[0];
}
/**
 * Seed one catalog_connections row directly (encrypted credential, active) so a
 * numeric cap can be reached without the connect route's validation. The count
 * gate (checkWithinLimit → countCatalogConnections) is a pure COUNT — the
 * credential content is irrelevant, but a real ciphertext keeps the row honest.
 */
async function seedCatalogConnection(tenantId: string, platform: string): Promise<string> {
  const id = randomUUID();
  const cipher = encryptCredential({
    storeUrl: `https://seed-${runNonce}.example.com`,
    consumerKey: `ck_${runNonce}`,
    consumerSecret: `cs_${runNonce}`,
  });
  await adminPool().query(
    `insert into catalog_connections (id, tenant_id, platform, credentials, currency, status)
     values ($1, $2, $3, $4, 'USD', 'active')`,
    [id, tenantId, platform, JSON.stringify(cipher)],
  );
  return id;
}
/** Seed `n` minimal products for a tenant in ONE statement (name, currency + defaults). */
async function seedProducts(tenantId: string, n: number): Promise<void> {
  await adminPool().query(
    `insert into products (tenant_id, name, currency)
     select $1, 'iso-plan-seed-' || g, 'USD' from generate_series(1, $2) g`,
    [tenantId, n],
  );
}

let server: WebServer | undefined;

httpDescribe("phase-4 plans + entitlements HTTP matrix (real app on :3100, chaty_test)", () => {
  beforeAll(async () => {
    server = await startWebServer();
  }, 150_000);

  afterAll(async () => {
    // platform_admins is platform-global (no tenant_id) and SHARED across the
    // whole suite run. Remove the row this file granted so a leftover admin can't
    // break http-platform.test.ts's "last admin" 409 assertion when vitest happens
    // to run that file after this one (file order is not guaranteed). Best-effort.
    if (adminUserId) {
      await adminPool()
        .query(`delete from platform_admins where user_id = $1`, [adminUserId])
        .catch(() => {});
    }
    await server?.stop();
  }, 30_000);

  // -------------------------------------------------------------------------
  describe("signup + bootstrap + a platform admin", () => {
    it("signs up A, B, and the platform admin user", async () => {
      const a = await api(jarA, "POST", "/api/auth/sign-up/email", {
        name: "Plans Tenant A Owner",
        email: emailA,
        password: PASSWORD,
      });
      expect(a.status, JSON.stringify(a.body)).toBe(200);
      const b = await api(jarB, "POST", "/api/auth/sign-up/email", {
        name: "Plans Tenant B Owner",
        email: emailB,
        password: PASSWORD,
      });
      expect(b.status, JSON.stringify(b.body)).toBe(200);
      const admin = await api(jarAdmin, "POST", "/api/auth/sign-up/email", {
        name: "Plans Platform Admin",
        email: adminEmail,
        password: PASSWORD,
      });
      expect(admin.status, JSON.stringify(admin.body)).toBe(200);
    });

    it("bootstraps tenants A and B (both default to the trial plan)", async () => {
      const bootA = await api(jarA, "POST", "/api/admin/bootstrap", {
        businessName: "Plans Isolation A",
        currency: "USD",
      });
      expect(bootA.status, JSON.stringify(bootA.body)).toBe(201);
      tenantAId = tenantOf(bootA)["id"] as string;
      expect(tenantAId).toMatch(/^[0-9a-f-]{36}$/);

      const bootB = await api(jarB, "POST", "/api/admin/bootstrap", {
        businessName: "Plans Isolation B",
        currency: "GEL",
      });
      expect(bootB.status, JSON.stringify(bootB.body)).toBe(201);
      tenantBId = tenantOf(bootB)["id"] as string;
      expect(tenantBId).not.toBe(tenantAId);

      // The schema default is 'trial' — the fail-closed baseline entitlement.
      expect(await readPlanDirect(tenantAId!)).toBe("trial");
      expect(await readPlanDirect(tenantBId!)).toBe("trial");
    });

    it("promotes ONLY the admin user into platform_admins (founder-bootstrap SQL)", async () => {
      adminUserId = await userIdByEmail(adminEmail);
      await grantPlatformAdmin(adminUserId);
      // Sanity: the admin can reach the console (a normal user cannot — the
      // exhaustive 404 sweep lives in http-platform.test.ts).
      const probe = await api(jarAdmin, "GET", "/api/platform/admins");
      expect(probe.status, JSON.stringify(probe.body)).toBe(200);
    });
  });

  // -------------------------------------------------------------------------
  // 1a. FEATURE gate (403): the plan does not INCLUDE a channel / integration.
  // -------------------------------------------------------------------------
  describe("entitlement FEATURE gate (403) is server-side + unbypassable (§11.5)", () => {
    beforeAll(async () => {
      // trial channels = [widget, telegram], integrations = [] (config source of truth).
      await setPlanDirect(tenantAId!, "trial");
    });

    it("on trial, connecting a WhatsApp channel → 403 plan_limit (feature not on plan)", async () => {
      const res = await api(jarA, "POST", "/api/admin/channels", {
        platform: "whatsapp",
        accessToken: `WA-${runNonce}`,
        phoneNumberId: `wa_${runNonce}`,
      });
      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(errorCode(res)).toBe("plan_limit");
      expect(rec(res.body)["feature"]).toBe("channel:whatsapp");
      expect(rec(res.body)["plan"]).toBe("trial");
      expect(rec(res.body)["upgradeTo"]).toBe("starter"); // cheapest plan with whatsapp
    });

    it("on trial, connecting a WooCommerce store → 403 plan_limit (integration not on plan)", async () => {
      const res = await api(jarA, "POST", "/api/admin/catalog", {
        platform: "woocommerce",
        storeUrl: `https://a-shop-${runNonce}.example.com`,
        consumerKey: `ck_${runNonce}`,
        consumerSecret: `cs_${runNonce}`,
      });
      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(errorCode(res)).toBe("plan_limit");
      expect(rec(res.body)["feature"]).toBe("integration:woocommerce");
      expect(rec(res.body)["plan"]).toBe("trial");
    });

    it("a client-sent plan:'pro' in the body CANNOT bypass the gate → still 403, DB plan untouched", async () => {
      const res = await api(jarA, "POST", "/api/admin/channels", {
        platform: "whatsapp",
        accessToken: `WA-${runNonce}`,
        phoneNumberId: `wa_${runNonce}`,
        // the smuggle: the server reads tenants.plan, never this field.
        plan: "pro",
        planId: "pro",
      });
      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(errorCode(res)).toBe("plan_limit");
      // The gate decided off the DB plan (trial), NOT the smuggled 'pro'.
      expect(rec(res.body)["plan"]).toBe("trial");
      expect(await readPlanDirect(tenantAId!), "a client field must never move the plan").toBe("trial");
      // Nothing was connected — the gate fired before the connect service ran.
      const list = await api(jarA, "GET", "/api/admin/channels");
      expect(itemsOf(list).some((c) => c["platform"] === "whatsapp")).toBe(false);
    });

    it("moving A UP to pro (server-side) LIFTS the feature gate → WhatsApp connects (201)", async () => {
      // pro channels include whatsapp AND maxChannels=10 (0 connected) → both gates pass.
      await setPlanDirect(tenantAId!, "pro");
      const res = await api(jarA, "POST", "/api/admin/channels", {
        platform: "whatsapp",
        accessToken: `WA-${runNonce}`,
        phoneNumberId: `wa_${runNonce}`,
      });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(rec(res.body)["platform"]).toBe("whatsapp");
    });
  });

  // -------------------------------------------------------------------------
  // 1b. NUMERIC cap (402) via catalog: reached at the plan limit, lifted by pro.
  // -------------------------------------------------------------------------
  describe("entitlement NUMERIC cap (402) — catalog connections (§11.5)", () => {
    beforeAll(async () => {
      // starter: maxCatalogConnections=1, integrations include woocommerce+shopify.
      await setPlanDirect(tenantAId!, "starter");
      // Occupy the single slot so the next connect is exactly at the cap (1/1).
      await seedCatalogConnection(tenantAId!, "woocommerce");
    });

    it("at the maxCatalogConnections cap (1/1), a Shopify connect → 402 plan_limit (quota reached)", async () => {
      // shopify IS on starter (feature gate passes) — the QUOTA gate is what fires.
      const res = await api(jarA, "POST", "/api/admin/catalog", {
        platform: "shopify",
        shop: `a-store-${runNonce}.myshopify.com`,
        accessToken: `shpat_iso_${runNonce}`,
      });
      expect(res.status, JSON.stringify(res.body)).toBe(402);
      expect(errorCode(res)).toBe("plan_limit");
      expect(rec(res.body)["limitKey"]).toBe("maxCatalogConnections");
      expect(rec(res.body)["limit"]).toBe(1);
      expect(rec(res.body)["current"]).toBe(1);
      expect(rec(res.body)["plan"]).toBe("starter");
      expect(rec(res.body)["upgradeTo"]).toBe("pro"); // cheapest plan with >1 catalog slots
    });

    it("moving A UP to pro LIFTS the quota → the same Shopify connect succeeds (201)", async () => {
      await setPlanDirect(tenantAId!, "pro"); // maxCatalogConnections=5
      const res = await api(jarA, "POST", "/api/admin/catalog", {
        platform: "shopify",
        shop: `a-store-${runNonce}.myshopify.com`,
        accessToken: `shpat_iso_${runNonce}`,
      });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(rec(res.body)["platform"]).toBe("shopify");
    });
  });

  // -------------------------------------------------------------------------
  // 1c. NUMERIC cap (402) via products — a pure-DB path (no external connect),
  // the cleanest place to prove a client-sent plan can't bypass a quota either.
  // -------------------------------------------------------------------------
  describe("entitlement NUMERIC cap (402) — products, incl. no client bypass (§11.5)", () => {
    beforeAll(async () => {
      await setPlanDirect(tenantAId!, "trial"); // maxProducts=50
      await seedProducts(tenantAId!, 50); // fill to the cap
    });

    it("at the maxProducts cap, creating a product → 402 plan_limit (quota reached)", async () => {
      const res = await api(jarA, "POST", "/api/admin/products", {
        name: `Over-limit product ${runNonce}`,
        variants: [{ price: "9.90" }],
      });
      expect(res.status, JSON.stringify(res.body)).toBe(402);
      expect(errorCode(res)).toBe("plan_limit");
      expect(rec(res.body)["limitKey"]).toBe("maxProducts");
      expect(rec(res.body)["limit"]).toBe(50);
      expect(Number(rec(res.body)["current"])).toBeGreaterThanOrEqual(50);
      expect(rec(res.body)["plan"]).toBe("trial");
    });

    it("a client-sent plan:'pro' in the body CANNOT bypass the quota → still 402, DB plan untouched", async () => {
      const res = await api(jarA, "POST", "/api/admin/products", {
        name: `Smuggle product ${runNonce}`,
        variants: [{ price: "9.90" }],
        plan: "pro",
        planId: "pro",
      });
      expect(res.status, JSON.stringify(res.body)).toBe(402);
      expect(errorCode(res)).toBe("plan_limit");
      expect(rec(res.body)["plan"]).toBe("trial");
      expect(await readPlanDirect(tenantAId!)).toBe("trial");
    });

    it("moving A UP to pro LIFTS the quota → the product is created (201)", async () => {
      await setPlanDirect(tenantAId!, "pro"); // maxProducts=100000
      const res = await api(jarA, "POST", "/api/admin/products", {
        name: `Now-allowed product ${runNonce}`,
        variants: [{ price: "9.90" }],
      });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(rec(res.body)["id"]).toMatch(/^[0-9a-f-]{36}$/);
    });
  });

  // -------------------------------------------------------------------------
  // 2. PLAN-CHANGE AUTHZ — POST /api/platform/plan is platform-admin only.
  // -------------------------------------------------------------------------
  describe("platform plan-change authz — privileged, no existence oracle (§11.5/§15.4)", () => {
    it("a platform admin CAN set A's plan → 200, and it appends the plan_events audit row", async () => {
      const before = await planEventCount(tenantAId!);
      const res = await api(jarAdmin, "POST", "/api/platform/plan", {
        tenantId: tenantAId,
        planId: "starter",
        reason: "isolation pilot set",
      });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(rec(res.body)["ok"]).toBe(true);
      expect(rec(res.body)["toPlan"]).toBe("starter");
      expect(rec(res.body)["changed"]).toBe(true); // was 'pro' after 1c's lift

      expect(await readPlanDirect(tenantAId!)).toBe("starter");
      expect(await planEventCount(tenantAId!), "exactly one audit row appended").toBe(before + 1);
      const evt = await latestPlanEvent(tenantAId!);
      expect(evt?.to_plan).toBe("starter");
      expect(evt?.actor, "the audited actor is the platform admin").toMatch(/^platform-admin:/);
    });

    it("tenant B (a normal user) CANNOT change A's plan → 404, and A's plan is untouched", async () => {
      const eventsBefore = await planEventCount(tenantAId!);
      const res = await api(jarB, "POST", "/api/platform/plan", {
        tenantId: tenantAId, // B names A's real id — must still be a plain 404
        planId: "pro",
      });
      // 404 (not 401/403): a normal user must not get an existence oracle for the console.
      expect(res.status, JSON.stringify(res.body)).toBe(404);
      expect(res.status).not.toBe(401);
      expect(res.status).not.toBe(403);
      expect(errorCode(res)).toBe("not_found");
      // The whole point: B's forbidden call changed NOTHING about A.
      expect(await readPlanDirect(tenantAId!), "B must not be able to move A's plan").toBe("starter");
      expect(await planEventCount(tenantAId!)).toBe(eventsBefore);
    });

    it("an anonymous caller → the SAME 404 (the console never reveals itself)", async () => {
      const res = await api(null, "POST", "/api/platform/plan", {
        tenantId: tenantAId,
        planId: "pro",
      });
      expect(res.status, JSON.stringify(res.body)).toBe(404);
      expect(errorCode(res)).toBe("not_found");
    });

    it("even for the admin, an UNKNOWN tenant id is the SAME 404 (forbidden == nonexistent)", async () => {
      const res = await api(jarAdmin, "POST", "/api/platform/plan", {
        tenantId: FALLBACK_UUID,
        planId: "pro",
      });
      expect(res.status, JSON.stringify(res.body)).toBe(404);
    });
  });

  // -------------------------------------------------------------------------
  // 3. GET /api/admin/plan is tenant-scoped: each cookie sees only its own plan.
  // -------------------------------------------------------------------------
  describe("GET /api/admin/plan is tenant-scoped — B never sees A's plan (§15.2)", () => {
    beforeAll(async () => {
      await setPlanDirect(tenantAId!, "pro");
      await setPlanDirect(tenantBId!, "starter");
    });

    it("GET /api/admin/plan under A reports A's own plan (pro)", async () => {
      const res = await api(jarA, "GET", "/api/admin/plan");
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(currentOf(res)["plan"]).toBe("pro");
      expect(currentOf(res)["planLabel"]).toBe("Pro");
    });

    it("GET /api/admin/plan under B reports B's OWN plan (starter) — A's plan never leaks", async () => {
      const res = await api(jarB, "GET", "/api/admin/plan");
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(currentOf(res)["plan"], "B must see B's plan, not A's").toBe("starter");
      expect(currentOf(res)["planLabel"]).toBe("Starter");
    });

    it("each tenant's usage counters are its OWN (RLS-scoped) — A's rows never inflate B's", async () => {
      const aRes = await api(jarA, "GET", "/api/admin/plan");
      const bRes = await api(jarB, "GET", "/api/admin/plan");

      // A carries the seeded catalog + products from the entitlement blocks; B has none.
      const aProducts = Number(usageFor(aRes, "maxProducts")?.["current"] ?? -1);
      const bProducts = Number(usageFor(bRes, "maxProducts")?.["current"] ?? -1);
      expect(aProducts, "A's own product count (>= the 50 seeded)").toBeGreaterThanOrEqual(50);
      expect(bProducts, "B's product count is B's own, not A's").toBeLessThan(aProducts);

      const bCatalog = Number(usageFor(bRes, "maxCatalogConnections")?.["current"] ?? -1);
      expect(bCatalog, "B connected no stores — A's catalog rows are invisible to B").toBe(0);
    });

    it("the owner-initiated change route is gateway-gated + tenant-scoped (no self-serve paid set)", async () => {
      // No merchant-of-record is wired, so an owner's upgrade request is a clear
      // 'gateway_pending' state — it must NEVER set a paid plan itself.
      const res: ApiResponse = await api(jarB, "POST", "/api/admin/plan/change", { plan: "pro" });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(rec(res.body)["status"]).toBe("gateway_pending");
      expect(rec(res.body)["requestedPlan"]).toBe("pro");
      // B's plan is provably UNCHANGED — the self-serve route cannot move it.
      expect(await readPlanDirect(tenantBId!), "a change request must not silently upgrade B").toBe("starter");
    });
  });
});
