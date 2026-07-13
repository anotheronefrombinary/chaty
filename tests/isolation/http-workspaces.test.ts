/**
 * v1.2 multi-workspace — the HTTP isolation matrix for workspace switching:
 *
 *   1. Owner creates a second workspace → both listed, new one active.
 *   2. Switch changes what GET /api/admin/tenant returns; data reads follow.
 *   3. Switching to ANOTHER USER'S tenant id → 404 (indistinguishable from
 *      nonexistent) and the active workspace does NOT change.
 *   4. A FORGED active-workspace cookie naming a foreign tenant falls back to
 *      the user's own first workspace — never foreign data (fail-closed).
 *   5. Workspace list never leaks foreign tenants.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  api,
  CookieJar,
  startWebServer,
  type WebServer,
} from "./http-helpers.js";

const PASSWORD = "correct-horse-battery";
const run = Date.now().toString(36);
const emailA = `ws-a-${run}@iso.test`;
const emailB = `ws-b-${run}@iso.test`;

const jarA = new CookieJar();
const jarB = new CookieJar();

let server: WebServer | undefined;
let shop1Id = "";
let shop2Id = "";
let tenantBId = "";

function rec(v: unknown): Record<string, unknown> {
  return (v ?? {}) as Record<string, unknown>;
}
function tenantOf(res: { body: unknown }): Record<string, unknown> {
  return rec(rec(res.body)["tenant"]);
}

describe("multi-workspace over HTTP", () => {
  beforeAll(async () => {
    server = await startWebServer();

    for (const [jar, email, name] of [
      [jarA, emailA, "WS User A"],
      [jarB, emailB, "WS User B"],
    ] as const) {
      const signup = await api(jar, "POST", "/api/auth/sign-up/email", {
        name,
        email,
        password: PASSWORD,
      });
      expect(signup.status, JSON.stringify(signup.body)).toBe(200);
    }
    const bootA = await api(jarA, "POST", "/api/admin/bootstrap", {
      businessName: "WS Shop One",
      currency: "USD",
    });
    expect(bootA.status, JSON.stringify(bootA.body)).toBe(201);
    shop1Id = tenantOf(bootA)["id"] as string;

    const bootB = await api(jarB, "POST", "/api/admin/bootstrap", {
      businessName: "WS Foreign",
      currency: "GEL",
    });
    expect(bootB.status, JSON.stringify(bootB.body)).toBe(201);
    tenantBId = tenantOf(bootB)["id"] as string;
  }, 180_000);

  afterAll(async () => {
    await server?.stop();
  }, 30_000);

  it("GET /api/admin/workspaces lists exactly the caller's workspaces", async () => {
    const res = await api(jarA, "GET", "/api/admin/workspaces");
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const list = rec(res.body)["workspaces"] as Array<Record<string, unknown>>;
    expect(list).toHaveLength(1);
    expect(rec(list[0]!["tenant"])["id"]).toBe(shop1Id);
    expect(list[0]!["active"]).toBe(true);
  });

  it("POST /api/admin/workspaces creates a second workspace and makes it active", async () => {
    const res = await api(jarA, "POST", "/api/admin/workspaces", {
      businessName: "WS Shop Two",
      currency: "EUR",
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(rec(res.body)["role"]).toBe("owner");
    shop2Id = tenantOf(res)["id"] as string;
    expect(shop2Id).not.toBe(shop1Id);

    const now = await api(jarA, "GET", "/api/admin/tenant");
    expect(tenantOf(now)["id"]).toBe(shop2Id);

    const list = await api(jarA, "GET", "/api/admin/workspaces");
    const ws = rec(list.body)["workspaces"] as Array<Record<string, unknown>>;
    expect(ws).toHaveLength(2);
    expect(ws.filter((w) => w["active"] === true)).toHaveLength(1);
    expect(
      rec(ws.find((w) => w["active"] === true)!["tenant"])["id"],
    ).toBe(shop2Id);
  });

  it("workspace data is separated: a product created in shop 2 is invisible after switching to shop 1", async () => {
    // Same body shape http.test.ts uses (strict schema: name + variants).
    const created = await api(jarA, "POST", "/api/admin/products", {
      name: "Only In Shop Two",
      variants: [{ price: "5.00" }],
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);

    const back = await api(jarA, "POST", "/api/admin/workspaces/switch", {
      tenantId: shop1Id,
    });
    expect(back.status, JSON.stringify(back.body)).toBe(200);
    expect(tenantOf(back)["id"]).toBe(shop1Id);

    // List envelope per http.test.ts's itemsOf(): { items: [...], total }.
    const products = await api(jarA, "GET", "/api/admin/products");
    expect(products.status).toBe(200);
    const items = rec(products.body)["items"] as Array<Record<string, unknown>>;
    expect(items.filter((p) => p["name"] === "Only In Shop Two")).toEqual([]);
  });

  it("switching to another user's tenant → 404, active workspace unchanged", async () => {
    const res = await api(jarA, "POST", "/api/admin/workspaces/switch", {
      tenantId: tenantBId,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(404);

    const still = await api(jarA, "GET", "/api/admin/tenant");
    expect(tenantOf(still)["id"]).toBe(shop1Id);
  });

  it("a FORGED active-workspace cookie naming a foreign tenant falls back to own data", async () => {
    jarA.absorb(
      new Response(null, {
        headers: { "set-cookie": `chaty_active_ws=${tenantBId}; Path=/` },
      }),
    );
    const res = await api(jarA, "GET", "/api/admin/tenant");
    expect(res.status).toBe(200);
    // Fallback = first-created workspace, and NEVER tenant B.
    expect(tenantOf(res)["id"]).toBe(shop1Id);

    // restore a legitimate selection for any later assertions
    const fix = await api(jarA, "POST", "/api/admin/workspaces/switch", {
      tenantId: shop1Id,
    });
    expect(fix.status).toBe(200);
  });

  it("X-Chaty-Workspace assertion: stale-tab header disagreeing with the active workspace → 409 workspace_changed", async () => {
    // jarA's active workspace is shop1 (restored above). A tab still
    // rendering shop2 echoes shop2 — the write must refuse, not misdirect.
    const res = await api(
      jarA,
      "GET",
      "/api/admin/tenant",
      undefined,
      { "x-chaty-workspace": shop2Id },
    );
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(rec(res.body)["error"]).toBe("workspace_changed");

    // Matching header → normal response (and absent header already covered
    // by every other test in this file).
    const ok = await api(
      jarA,
      "GET",
      "/api/admin/tenant",
      undefined,
      { "x-chaty-workspace": shop1Id },
    );
    expect(ok.status).toBe(200);
    expect(tenantOf(ok)["id"]).toBe(shop1Id);
  });

  it("user B's workspace list never contains user A's tenants", async () => {
    const res = await api(jarB, "GET", "/api/admin/workspaces");
    const list = rec(res.body)["workspaces"] as Array<Record<string, unknown>>;
    expect(list).toHaveLength(1);
    expect(rec(list[0]!["tenant"])["id"]).toBe(tenantBId);
  });
});
