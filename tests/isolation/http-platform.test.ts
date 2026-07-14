/**
 * HTTP-level isolation matrix for the SECURITY-CRITICAL platform owner console
 * (SPEC §15.4 / §14.5 / §17.3) — the ONE god-mode surface. Companion of
 * http.test.ts (admin CRUD) and http-chat.test.ts (widget/agent); this file owns
 * /platform + every /api/platform/* route.
 *
 * Everything goes through the REAL stack booted on :3100 against chaty_test:
 * better-auth signup → session cookies → /api/platform/* handlers → guard.ts
 * (requirePlatformAdmin) → the platform libs (admins / impersonation / kill
 * switch / dead-letters) → withTenant/RLS. The keyless model belt (MODEL_PROVIDER
 * =mock, EMBEDDINGS_PROVIDER=fake) is forced in the child env by http-helpers.ts;
 * the console never touches the model, so it is irrelevant here.
 *
 * The rules under test (from the brief — the console's existence must never leak):
 *   - EXISTENCE HIDING: /platform and every /api/platform/* route answer a plain
 *     404 for a normal tenant user AND for an anonymous caller — NEVER 401/403,
 *     which would confirm the surface exists. Only a user seeded into
 *     platform_admins may reach it (the founder-bootstrap SQL path, mirrored by
 *     grantPlatformAdmin below).
 *   - AUDITED, TENANT-SCOPED IMPERSONATION (§14.5): opening an impersonation of
 *     tenant A writes ONE admin_impersonations row scoped to A (tenant_id = A,
 *     the acting admin, ended_at NULL). That row lives under A's RLS context — B
 *     cannot see it and no row is written for B ("an impersonation of A cannot
 *     touch B"). Stop stamps ended_at and clears the cookie.
 *   - KILL SWITCH (§17.3): only an admin can flip platform_flags.platform_paused;
 *     the test flips it on then back off so no later suite inherits a paused
 *     platform.
 *   - ROUTE INVENTORY GUARD: every (method, route) under app/api/platform on disk
 *     must appear in PLATFORM_ENDPOINTS — a new platform route cannot ship without
 *     landing here with real coverage (the full-api guard in http-chat.test.ts
 *     enforces the same across the whole surface).
 *
 * Fast-skip: CHATY_SKIP_HTTP=1 skips the server-backed blocks (the inventory
 * guard still runs — it needs no server). Tagged describe.sequential: later
 * blocks consume state (tenants, admin id, impersonation id) created by earlier
 * ones.
 */
import { randomUUID } from "node:crypto";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  api,
  BASE_URL,
  CookieJar,
  discoverRoutes,
  startWebServer,
  type WebServer,
} from "./http-helpers.js";
import { REPO_ROOT, adminPool, appPool, withGuc } from "./helpers.js";

const SKIP_HTTP = process.env["CHATY_SKIP_HTTP"] === "1";
const httpDescribe = SKIP_HTTP ? describe.skip : describe.sequential;

/** Valid-but-nonexistent uuid for probes fired before any real id exists. */
const FALLBACK_UUID = "00000000-0000-4000-8000-000000000000";

// --- per-run actors (unique emails: watch-mode re-runs must not collide) ---
const runNonce = randomUUID().slice(0, 8);
const PASSWORD = "correct-horse-battery";
/** The seeded platform admin (no tenant — platform-admin identity is pre-tenant). */
const jarAdmin = new CookieJar();
/** A NORMAL tenant user (owner of tenant A) — deliberately NOT a platform admin. */
const jarA = new CookieJar();
/** A second normal tenant (owner of tenant B) — the "cannot touch B" control. */
const jarB = new CookieJar();
const adminEmail = `plat-admin-${runNonce}@isolation.test`;
const emailA = `plat-a-${runNonce}@isolation.test`;
const emailB = `plat-b-${runNonce}@isolation.test`;

// --- state produced by earlier blocks, consumed by later ones ---
let tenantAId: string | undefined;
let tenantBId: string | undefined;
let adminUserId: string | undefined;
let impersonationId: string | undefined;

// --- tiny unknown-body accessors (route responses are untyped JSON) ---
const rec = (v: unknown): Record<string, unknown> =>
  typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
const errorCode = (res: { body: unknown }): unknown => rec(res.body)["error"];
const tenantOf = (res: { body: unknown }): Record<string, unknown> =>
  rec(rec(res.body)["tenant"]);
const adminIdsOf = (res: { body: unknown }): unknown[] => {
  const admins = rec(res.body)["admins"];
  return Array.isArray(admins) ? admins.map((a) => rec(a)["userId"]) : [];
};

// --- chaty_admin probes (bypass RLS): seed the admin + inspect audit rows ---
async function userIdByEmail(email: string): Promise<string> {
  const res = await adminPool().query<{ id: string }>(
    `select id from "user" where lower(email) = lower($1) limit 1`,
    [email],
  );
  const id = res.rows[0]?.id;
  if (!id) throw new Error(`http-platform: no "user" row for ${email}`);
  return id;
}
/** The founder-bootstrap path (README.md): a direct insert into platform_admins. */
async function grantPlatformAdmin(userId: string): Promise<void> {
  await adminPool().query(
    `insert into platform_admins (user_id) values ($1) on conflict (user_id) do nothing`,
    [userId],
  );
}
async function impersonationRow(
  id: string,
): Promise<{ tenant_id: string; platform_admin_user_id: string; ended_at: unknown } | undefined> {
  const res = await adminPool().query<{
    tenant_id: string;
    platform_admin_user_id: string;
    ended_at: unknown;
  }>(
    `select tenant_id, platform_admin_user_id, ended_at from admin_impersonations where id = $1`,
    [id],
  );
  return res.rows[0];
}
async function openImpersonationCount(tenantId: string): Promise<number> {
  const res = await adminPool().query<{ n: number }>(
    `select count(*)::int as n from admin_impersonations where tenant_id = $1 and ended_at is null`,
    [tenantId],
  );
  return Number(res.rows[0]?.n ?? -1);
}
/** How many rows with this id are VISIBLE under a given tenant's RLS context. */
async function visibleUnderTenant(tenantId: string, impersonationId: string): Promise<number> {
  return withGuc(appPool(), tenantId, async (client) => {
    const res = await client.query<{ n: number }>(
      `select count(*)::int as n from admin_impersonations where id = $1`,
      [impersonationId],
    );
    return Number(res.rows[0]?.n ?? -1);
  });
}
async function platformPaused(): Promise<boolean> {
  const res = await adminPool().query<{ value: unknown }>(
    `select value from platform_flags where key = 'platform_paused'`,
  );
  return res.rows[0]?.value === true;
}

/**
 * GET a /platform *page* (not an API route). Unlike api(), this allows a long
 * timeout: the FIRST hit to a page compiles its whole React/shadcn/lucide tree
 * under cold Turbopack, which can exceed api()'s fixed 20s abort. Returns just
 * the status (the page body is HTML, not JSON we assert on).
 */
async function pageStatus(jar: CookieJar | null, pathname: string): Promise<number> {
  const headers: Record<string, string> = {};
  const cookie = jar?.header();
  if (cookie !== undefined) headers["cookie"] = cookie;
  const res = await fetch(`${BASE_URL}${pathname}`, {
    method: "GET",
    headers,
    redirect: "manual",
    signal: AbortSignal.timeout(90_000),
  });
  jar?.absorb(res);
  await res.arrayBuffer(); // drain the body so the socket is freed
  return res.status;
}

// -----------------------------------------------------------------------------
// Route inventory — single source of truth for the negative sweep AND the guard.
// -----------------------------------------------------------------------------
interface PlatformEndpoint {
  method: string;
  /** Route pattern exactly as discovered from the filesystem. */
  route: string;
  /** Concrete path for the sweep (ids resolved lazily). */
  probePath: () => string;
}

const PLATFORM_ENDPOINTS: PlatformEndpoint[] = [
  { method: "GET", route: "/api/platform/admins", probePath: () => "/api/platform/admins" },
  { method: "POST", route: "/api/platform/admins", probePath: () => "/api/platform/admins" },
  { method: "DELETE", route: "/api/platform/admins", probePath: () => "/api/platform/admins" },
  {
    method: "POST",
    route: "/api/platform/dead-letters/[id]/reenqueue",
    probePath: () => `/api/platform/dead-letters/${FALLBACK_UUID}/reenqueue`,
  },
  {
    method: "POST",
    route: "/api/platform/impersonation/stop",
    probePath: () => "/api/platform/impersonation/stop",
  },
  { method: "POST", route: "/api/platform/kill-switch", probePath: () => "/api/platform/kill-switch" },
  {
    method: "POST",
    route: "/api/platform/tenants/[id]/impersonate",
    probePath: () => `/api/platform/tenants/${tenantAId ?? FALLBACK_UUID}/impersonate`,
  },
  // §11.5 phase-4 plan management (the PRIVILEGED pilot path — a plan change that
  // grants access + credits). Platform-admin only: the negative sweep below proves
  // a normal tenant user AND anon both get a plain 404 (no existence oracle). The
  // positive control (an admin can set a plan, B cannot change A's) lives in
  // http-plans.test.ts, which also owns the tenant-facing entitlement matrix.
  { method: "POST", route: "/api/platform/plan", probePath: () => "/api/platform/plan" },
  {
    method: "POST",
    route: "/api/platform/plan/allowance",
    probePath: () => "/api/platform/plan/allowance",
  },
];

let server: WebServer | undefined;

httpDescribe("platform console HTTP matrix (real app on :3100, chaty_test)", () => {
  beforeAll(async () => {
    server = await startWebServer();
  }, 150_000);

  afterAll(async () => {
    // Defensive: never leave the platform paused for a later suite.
    try {
      await adminPool().query(
        `update platform_flags set value = 'false'::jsonb where key = 'platform_paused'`,
      );
    } catch {
      // pool/db already torn down — nothing to reset
    }
    await server?.stop();
  }, 30_000);

  // ---------------------------------------------------------------------------
  describe("provision a platform admin + two normal tenants", () => {
    it("signs up the platform-admin user and the two tenant owners", async () => {
      const admin = await api(jarAdmin, "POST", "/api/auth/sign-up/email", {
        name: "Platform Admin",
        email: adminEmail,
        password: PASSWORD,
      });
      expect(admin.status, JSON.stringify(admin.body)).toBe(200);
      expect(jarAdmin.header()).toContain("session_token");

      const a = await api(jarA, "POST", "/api/auth/sign-up/email", {
        name: "Tenant A Owner",
        email: emailA,
        password: PASSWORD,
      });
      expect(a.status, JSON.stringify(a.body)).toBe(200);

      const b = await api(jarB, "POST", "/api/auth/sign-up/email", {
        name: "Tenant B Owner",
        email: emailB,
        password: PASSWORD,
      });
      expect(b.status, JSON.stringify(b.body)).toBe(200);
    });

    it("bootstraps tenant A and tenant B (the impersonation targets)", async () => {
      const bootA = await api(jarA, "POST", "/api/admin/bootstrap", {
        businessName: "Platform Isolation A",
        currency: "USD",
      });
      expect(bootA.status, JSON.stringify(bootA.body)).toBe(201);
      tenantAId = tenantOf(bootA)["id"] as string;
      expect(tenantAId).toMatch(/^[0-9a-f-]{36}$/);

      const bootB = await api(jarB, "POST", "/api/admin/bootstrap", {
        businessName: "Platform Isolation B",
        currency: "USD",
      });
      expect(bootB.status, JSON.stringify(bootB.body)).toBe(201);
      tenantBId = tenantOf(bootB)["id"] as string;
      expect(tenantBId).not.toBe(tenantAId);
    });

    it("promotes ONLY the admin user into platform_admins (founder-bootstrap SQL)", async () => {
      adminUserId = await userIdByEmail(adminEmail);
      await grantPlatformAdmin(adminUserId);
      expect(adminUserId).toBeTruthy();
      // Sanity: the admin can now reach the console; jarA (a tenant owner) cannot
      // — proven exhaustively by the sweep below.
      const probe = await api(jarAdmin, "GET", "/api/platform/admins");
      expect(probe.status, JSON.stringify(probe.body)).toBe(200);
    });

    it("GET /api/admin/profile reports platformAdmin only for the caller's own status", async () => {
      // Drives the dashboard's Admin panel menu item. The flag is strictly
      // self-scoped: true for the promoted admin, false for a tenant owner —
      // and grants no access by itself (the 404 sweep below stays authoritative).
      const admin = await api(jarAdmin, "GET", "/api/admin/profile");
      expect(admin.status, JSON.stringify(admin.body)).toBe(200);
      expect((admin.body as { platformAdmin?: unknown }).platformAdmin).toBe(true);

      const normal = await api(jarA, "GET", "/api/admin/profile");
      expect(normal.status, JSON.stringify(normal.body)).toBe(200);
      expect((normal.body as { platformAdmin?: unknown }).platformAdmin).toBe(false);
    });
  });

  // ---------------------------------------------------------------------------
  describe("existence hiding: every /api/platform/* route is 404 for a normal user AND anon", () => {
    for (const endpoint of PLATFORM_ENDPOINTS) {
      it(`${endpoint.method} ${endpoint.route} under a normal tenant user → 404 not_found (NOT 401/403)`, async () => {
        const res = await api(jarA, endpoint.method, endpoint.probePath());
        expect(res.status, JSON.stringify(res.body)).toBe(404);
        // The whole point: a normal user must not get 401/403 (an existence oracle).
        expect(res.status).not.toBe(401);
        expect(res.status).not.toBe(403);
        expect(errorCode(res)).toBe("not_found");
      });

      it(`${endpoint.method} ${endpoint.route} unauthenticated → 404 not_found`, async () => {
        const res = await api(null, endpoint.method, endpoint.probePath());
        expect(res.status, JSON.stringify(res.body)).toBe(404);
        expect(errorCode(res)).toBe("not_found");
      });
    }
  });

  // ---------------------------------------------------------------------------
  describe("the seeded platform admin can operate the console (the gate opens)", () => {
    it("GET /api/platform/admins lists the seeded admin", async () => {
      const res = await api(jarAdmin, "GET", "/api/platform/admins");
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(adminIdsOf(res)).toContain(adminUserId);
    });

    it("POST /api/platform/admins with an unknown email → 404 user_not_found (handler ran past the gate)", async () => {
      // A resource-404 with a DISTINCT error code — proves the admin passed the
      // gate and the handler executed (a non-admin gets error:"not_found" first).
      const res = await api(jarAdmin, "POST", "/api/platform/admins", {
        email: `nobody-${runNonce}@nonexistent.test`,
      });
      expect(res.status, JSON.stringify(res.body)).toBe(404);
      expect(errorCode(res)).toBe("user_not_found");
    });

    it("DELETE /api/platform/admins refuses to remove the last admin → 409 (admin preserved)", async () => {
      const res = await api(jarAdmin, "DELETE", "/api/platform/admins", { userId: adminUserId });
      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(errorCode(res)).toBe("last_admin");
      const still = await api(jarAdmin, "GET", "/api/platform/admins");
      expect(adminIdsOf(still)).toContain(adminUserId);
    });

    it("POST /api/platform/kill-switch flips the §17.3 platform pause on then back off", async () => {
      const on = await api(jarAdmin, "POST", "/api/platform/kill-switch", { paused: true });
      expect(on.status, JSON.stringify(on.body)).toBe(200);
      expect(rec(on.body)["paused"]).toBe(true);
      expect(await platformPaused(), "platform_flags must reflect the pause").toBe(true);

      const off = await api(jarAdmin, "POST", "/api/platform/kill-switch", { paused: false });
      expect(off.status, JSON.stringify(off.body)).toBe(200);
      expect(rec(off.body)["paused"]).toBe(false);
      expect(await platformPaused()).toBe(false);
    });

    it("POST dead-letters/:id/reenqueue as admin reaches the handler (not the gate 404)", async () => {
      // Resilient by construction (dead-letters.ts): a nonexistent job — or an
      // uninitialized pgboss schema — resolves to a resource-404 whose message is
      // NOT the gate's "Not found.", proving the admin cleared requirePlatformAdmin.
      const res = await api(jarAdmin, "POST", `/api/platform/dead-letters/${randomUUID()}/reenqueue`);
      expect(res.status, JSON.stringify(res.body)).toBe(404);
      expect(rec(res.body)["message"], "handler-404, not the gate-404").not.toBe("Not found.");
    });
  });

  // ---------------------------------------------------------------------------
  describe("audited, tenant-scoped impersonation (SPEC §14.5)", () => {
    it("opening an impersonation of A writes ONE audit row scoped to A", async () => {
      const res = await api(jarAdmin, "POST", `/api/platform/tenants/${tenantAId}/impersonate`, {
        reason: "isolation audit",
      });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(rec(res.body)["tenantId"]).toBe(tenantAId);
      impersonationId = rec(res.body)["impersonationId"] as string;
      expect(impersonationId).toMatch(/^[0-9a-f-]{36}$/);
      // A signed, httpOnly, tenant-bound cookie is now in the admin's jar.
      expect(jarAdmin.header()).toContain("chaty_impersonation");

      const row = await impersonationRow(impersonationId);
      expect(row?.tenant_id, "the audit row is bound to tenant A").toBe(tenantAId);
      expect(row?.platform_admin_user_id).toBe(adminUserId);
      expect(row?.ended_at, "a freshly opened impersonation is live (ended_at NULL)").toBeNull();
    });

    it("the impersonation of A is invisible to B and writes nothing for B", async () => {
      // The row lives under A's RLS context: visible with A's GUC, hidden under B's.
      expect(await visibleUnderTenant(tenantAId!, impersonationId!)).toBe(1);
      expect(
        await visibleUnderTenant(tenantBId!, impersonationId!),
        "an impersonation of A must be RLS-invisible to tenant B",
      ).toBe(0);
      expect(
        await openImpersonationCount(tenantBId!),
        "impersonating A must not open any session against B",
      ).toBe(0);
    });

    it("impersonating an unknown tenant id → 404 (indistinguishable from forbidden)", async () => {
      const res = await api(jarAdmin, "POST", `/api/platform/tenants/${FALLBACK_UUID}/impersonate`, {
        reason: "no such tenant",
      });
      expect(res.status, JSON.stringify(res.body)).toBe(404);
    });

    it("POST /api/platform/impersonation/stop stamps ended_at and clears the cookie", async () => {
      const res = await api(jarAdmin, "POST", "/api/platform/impersonation/stop");
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(rec(res.body)["ok"]).toBe(true);

      const row = await impersonationRow(impersonationId!);
      expect(row?.ended_at, "stop must stamp ended_at on the audit row").not.toBeNull();
      // The signed cookie was cleared (Max-Age=0) — the session cookie remains.
      expect(jarAdmin.header() ?? "").not.toContain("chaty_impersonation");
    });
  });

  // ---------------------------------------------------------------------------
  describe("the /platform console pages hide from non-admins (SPEC §15.4)", () => {
    // Generous per-test timeout: the first hit to a /platform page compiles the
    // whole React/shadcn/lucide tree under cold Turbopack (> the default 30s).
    const PAGE_TIMEOUT_MS = 120_000;

    it(
      "GET /platform under a normal tenant user → 404 (ordinary not-found page)",
      async () => {
        expect(await pageStatus(jarA, "/platform")).toBe(404);
      },
      PAGE_TIMEOUT_MS,
    );

    it(
      "GET /platform unauthenticated → 404",
      async () => {
        expect(await pageStatus(null, "/platform")).toBe(404);
      },
      PAGE_TIMEOUT_MS,
    );

    it(
      "GET /platform/admins (a deep console page) under a normal tenant user → 404",
      async () => {
        expect(await pageStatus(jarA, "/platform/admins")).toBe(404);
      },
      PAGE_TIMEOUT_MS,
    );

    it(
      "GET /platform as the seeded platform admin renders the console (not 404)",
      async () => {
        expect(await pageStatus(jarAdmin, "/platform")).toBe(200);
      },
      PAGE_TIMEOUT_MS,
    );
  });
});

// -----------------------------------------------------------------------------
// Pure filesystem guard — runs even under CHATY_SKIP_HTTP=1 and even if the
// server never boots: a new /api/platform/* route cannot ship without landing in
// PLATFORM_ENDPOINTS (which drives the negative sweep above). The full-surface
// guard in http-chat.test.ts enforces the same across api/** + v1/**.
// -----------------------------------------------------------------------------
const PLATFORM_API_DIR = path.join(REPO_ROOT, "apps/web/src/app/api/platform");

describe("platform route inventory guard (apps/web/src/app/api/platform)", () => {
  const discovered = discoverRoutes(PLATFORM_API_DIR, "/api/platform");
  const discoveredKeys = discovered.map((e) => `${e.method} ${e.route}`);
  const coveredKeys = PLATFORM_ENDPOINTS.map((e) => `${e.method} ${e.route}`);

  it("finds the platform API on disk (sanity floor)", () => {
    // 9 handlers as of phase 4 (week-6 base: admins GET/POST/DELETE; dead-letter
    // reenqueue; impersonation stop; kill-switch; tenant impersonate — plus the
    // §11.5 plan POST + plan/allowance POST) — an empty/renamed directory must
    // fail loudly, not vacuously pass the comparison below.
    expect(discoveredKeys.length).toBeGreaterThanOrEqual(9);
  });

  it("every /api/platform/* route on disk is covered by this matrix", () => {
    const covered = new Set(coveredKeys);
    const uncovered = discoveredKeys.filter((key) => !covered.has(key));
    expect(
      uncovered,
      `platform route(s) NOT covered by the platform isolation matrix — a normal-user 404 ` +
        `sweep + a PLATFORM_ENDPOINTS entry must land in http-platform.test.ts before shipping: ${uncovered.join(", ")}`,
    ).toEqual([]);
  });

  it("no stale covered entries (every covered route still exists on disk)", () => {
    const onDisk = new Set(discoveredKeys);
    const stale = coveredKeys.filter((key) => !onDisk.has(key));
    expect(
      stale,
      `PLATFORM_ENDPOINTS entries for routes that no longer exist — remove them: ${stale.join(", ")}`,
    ).toEqual([]);
  });

  it("covered list has no duplicates", () => {
    expect(new Set(coveredKeys).size).toBe(coveredKeys.length);
  });
});
