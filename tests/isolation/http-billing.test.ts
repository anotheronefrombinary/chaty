/**
 * HTTP-level cross-tenant matrix for the WEEK-4/5 BILLING + WIDGET-CONFIG surface
 * — credits/usage/ledger (SPEC §5/§6), the widget appearance settings (§15.2),
 * the PUBLIC widget config endpoint (§8/§15.3), and the signature-authed Stripe
 * webhook (§5.2/§14.5). The companion of http.test.ts (admin CRUD) and
 * http-chat.test.ts (agent/widget chat); this file owns the money + widget-config
 * isolation and the webhook signature/idempotency proof.
 *
 * Everything goes through the REAL stack booted on :3100 against chaty_test:
 * better-auth signup → session cookies → Next route handlers → guard.ts / the
 * withBillingRouteErrors mapper → @chaty/core billing → withTenant/RLS. The model
 * runs KEYLESS (MODEL_PROVIDER=mock) exactly like the sibling suites.
 *
 * STRIPE, key-gated but keyless: this suite boots its OWN server with a DUMMY
 * STRIPE_SECRET_KEY + a local STRIPE_WEBHOOK_SECRET (via startWebServer's
 * per-suite env) so the webhook route reaches signature verification instead of
 * the key-gated 503. `new Stripe(key)` + constructEvent are PURE-LOCAL crypto (no
 * network), and handleStripeEvent never touches the Stripe client — so no real
 * Stripe key or call is involved. The signed test event is produced here with
 * Node crypto in Stripe's documented `t=…,v1=hmac_sha256(secret, `${t}.${body}`)`
 * scheme. ALLOW_ADMIN_CREDIT_GRANTS=1 is set on THIS server only, so the grant
 * route's tenant-scoping is observable (the other suites keep the default-OFF
 * `grants_disabled` behaviour). These overrides never leak to the other suites'
 * servers — each startWebServer() builds its own env.
 *
 * The matrix (SPEC §3 item 4 — foreign must be indistinguishable from
 * nonexistent — applied to §5/§6/§8/§15.2/§15.3):
 *   - two tenants A/B provisioned through the real auth + bootstrap routes, then
 *     seeded (as chaty_admin) with DISTINCT balances + distinctively-ref'd ledger
 *     rows so cross-tenant leakage would be visible;
 *   - usage + ledger are id-less reads: each cookie sees ONLY its own tenant's
 *     balance/ledger; A's ledger ref never appears under B, and vice versa;
 *   - a real owner grant credits ONLY the caller's tenant — B's balance/ledger is
 *     provably untouched — and an unauthenticated grant is 401;
 *   - widget-settings is id-less: B's GET reflects B's own defaults, never A's
 *     brand/welcome/allowed-domains; the strict whitelist rejects a body carrying
 *     credit_balance / litellm_key / public_key / model / agent_paused / tenant_id
 *     (400 invalid_body, nothing applied — privileged fields provably unchanged);
 *   - GET /v1/widget/config leaks NO secret (litellm_key, credit balance,
 *     public_key, the raw settings blob, admin-only allowed_domains, model are all
 *     absent — only the frozen public appearance keys), reflects the caller's key
 *     tenant, and 401s an unknown/missing key;
 *   - the Stripe webhook rejects a missing (400 missing_signature) and a bad (400
 *     invalid_signature) signature, credits a verified checkout.session.completed
 *     ONCE, and is idempotent: the same event_id delivered twice grants exactly
 *     one purchase (webhook_events dedup + the ledger purchase-ref unique index);
 *   - ROUTE INVENTORY GUARD (webhooks surface): every (method, route) under
 *     apps/web/src/app/webhooks — which neither http.test.ts (api/admin) nor
 *     http-chat.test.ts (api + v1) scans — must be covered here, so a future
 *     provider webhook cannot ship without isolation coverage.
 *
 * Fast-skip: CHATY_SKIP_HTTP=1 skips the server-backed blocks (the webhook
 * inventory guard still runs — it needs no server). Tagged describe.sequential:
 * later blocks consume state (tenants, balances, settings) created by earlier ones.
 */
import { createHmac, randomUUID } from "node:crypto";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  api,
  BASE_URL,
  CookieJar,
  discoverRoutes,
  startWebServer,
  type ApiResponse,
  type WebServer,
} from "./http-helpers.js";
import { REPO_ROOT, adminPool } from "./helpers.js";

const SKIP_HTTP = process.env["CHATY_SKIP_HTTP"] === "1";
const httpDescribe = SKIP_HTTP ? describe.skip : describe.sequential;

// --- per-run actors (unique emails/keys: watch-mode re-runs must not collide) ---
const runNonce = randomUUID().slice(0, 8);
const PASSWORD = "correct-horse-battery";
const jarA = new CookieJar();
const jarB = new CookieJar();
const emailA = `billing-a-${runNonce}@isolation.test`;
const emailB = `billing-b-${runNonce}@isolation.test`;
const TENANT_A_NAME = "Billing Isolation A";
const TENANT_B_NAME = "Billing Isolation B";

/** Seeded balances — bootstrap grants 0, so we top up as chaty_admin (distinct). */
const SEED_BALANCE_A = 40;
const SEED_BALANCE_B = 90;
/** Distinct ledger refs so a cross-tenant leak would be visible by ref. */
const LEDGER_REF_A = `led-a-${runNonce}`;
const LEDGER_REF_B = `led-b-${runNonce}`;
const GRANT_REF_A = `grant-a-${runNonce}`;

/** A's legitimately-set widget appearance — the values B must never see. */
const WIDGET_BRAND_A = "#abcdef";
const WIDGET_WELCOME_A = `A widget welcome ${runNonce}`;
const WIDGET_DISCLOSURE_A = "A custom disclosure";
const WIDGET_QUESTION_A = "How do I reach A support?";
const WIDGET_DOMAIN_A = "a-shop.example.com";
/** Platform default brand — what a tenant that set nothing resolves to (§15.3). */
const DEFAULT_BRAND = "#4f46e5";

// --- Stripe test env (DUMMY key, LOCAL secret — no real Stripe, no network) ---
const STRIPE_SECRET_KEY = "sk_test_isolation_dummy";
const STRIPE_WEBHOOK_SECRET = "whsec_isolation_test_secret";

// --- state produced by earlier blocks, consumed by later ones ---
let tenantAId: string | undefined;
let tenantBId: string | undefined;
let publicKeyA: string | undefined;
let publicKeyB: string | undefined;

// --- tiny unknown-body accessors (route responses are untyped JSON) ---
const rec = (v: unknown): Record<string, unknown> =>
  typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
const errorCode = (res: { body: unknown }): unknown => rec(res.body)["error"];
const tenantOf = (res: { body: unknown }): Record<string, unknown> =>
  rec(rec(res.body)["tenant"]);
const widgetOf = (res: { body: unknown }): Record<string, unknown> =>
  rec(rec(res.body)["widget"]);
const embedOf = (res: { body: unknown }): Record<string, unknown> =>
  rec(rec(res.body)["embed"]);
const domainsOf = (res: { body: unknown }): unknown[] => {
  const d = rec(res.body)["allowedDomains"];
  return Array.isArray(d) ? d : [];
};
const ledgerItems = (res: { body: unknown }): Record<string, unknown>[] => {
  const items = rec(res.body)["items"];
  return Array.isArray(items) ? items.map(rec) : [];
};
const hasRef = (rows: Record<string, unknown>[], ref: string): boolean =>
  rows.some((r) => r["ref"] === ref);

// --- chaty_admin probes (bypass RLS): seed + verify DB state cross-tenant ---
async function dbBalance(tenantId: string): Promise<number> {
  const res = await adminPool().query<{ credit_balance: number | string }>(
    `select credit_balance from tenants where id = $1`,
    [tenantId],
  );
  return Number(res.rows[0]?.credit_balance ?? -999);
}
async function setBalance(tenantId: string, balance: number): Promise<void> {
  await adminPool().query(`update tenants set credit_balance = $2 where id = $1`, [
    tenantId,
    balance,
  ]);
}
async function insertLedger(
  tenantId: string,
  delta: number,
  reason: string,
  ref: string,
): Promise<void> {
  await adminPool().query(
    `insert into credit_ledger (tenant_id, delta, reason, ref) values ($1, $2, $3, $4)`,
    [tenantId, delta, reason, ref],
  );
}
async function purchaseCount(tenantId: string, ref: string): Promise<number> {
  const res = await adminPool().query<{ n: number | string }>(
    `select count(*)::int as n from credit_ledger
       where tenant_id = $1 and reason = 'purchase' and ref = $2`,
    [tenantId, ref],
  );
  return Number(res.rows[0]?.n ?? -1);
}

// --- Stripe webhook helpers (Node-crypto signing; no stripe SDK dependency) ---
/**
 * Build a Stripe `stripe-signature` header for `rawBody` under `secret`, using
 * Stripe's documented scheme: v1 = hex(HMAC-SHA256(secret, `${timestamp}.${rawBody}`)),
 * secret used verbatim as the HMAC key. Verified against the Stripe Node SDK's
 * constructEvent/generateTestHeaderString contract (default 300s tolerance).
 */
function stripeSignature(
  rawBody: string,
  secret: string,
  timestamp: number = Math.floor(Date.now() / 1000),
): string {
  const v1 = createHmac("sha256", secret).update(`${timestamp}.${rawBody}`, "utf8").digest("hex");
  return `t=${timestamp},v1=${v1}`;
}

/**
 * POST a RAW body to /webhooks/stripe with an optional stripe-signature header —
 * NOT the JSON cookie-jar `api()` helper: the signature is computed over the exact
 * bytes the route reads via request.text(), so the test must own the raw string.
 */
async function postWebhook(rawBody: string, signature: string | null): Promise<ApiResponse> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (signature !== null) headers["stripe-signature"] = signature;
  const res = await fetch(`${BASE_URL}/webhooks/stripe`, {
    method: "POST",
    headers,
    body: rawBody,
    redirect: "manual",
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  let parsed: unknown;
  if (text !== "") {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }
  return { status: res.status, body: parsed, headers: res.headers };
}

let server: WebServer | undefined;

httpDescribe("billing + widget-config HTTP matrix (real app on :3100, chaty_test)", () => {
  beforeAll(async () => {
    server = await startWebServer({
      // Key-gated path OPENED with a dummy key + local secret (no network); see file header.
      STRIPE_SECRET_KEY,
      STRIPE_WEBHOOK_SECRET,
      BILLING_SUCCESS_URL: "http://localhost:3100/billing/success",
      BILLING_CANCEL_URL: "http://localhost:3100/billing/cancel",
      // Make the grant route's tenant-scoping observable on THIS server only.
      ALLOW_ADMIN_CREDIT_GRANTS: "1",
    });
  }, 150_000);

  afterAll(async () => {
    await server?.stop();
  }, 30_000);

  // -------------------------------------------------------------------------
  describe("signup + onboarding + credit seeding", () => {
    it("signs up A and B and provisions their tenants", async () => {
      const signupA = await api(jarA, "POST", "/api/auth/sign-up/email", {
        name: "Billing User A",
        email: emailA,
        password: PASSWORD,
      });
      expect(signupA.status, JSON.stringify(signupA.body)).toBe(200);
      const signupB = await api(jarB, "POST", "/api/auth/sign-up/email", {
        name: "Billing User B",
        email: emailB,
        password: PASSWORD,
      });
      expect(signupB.status, JSON.stringify(signupB.body)).toBe(200);

      const bootA = await api(jarA, "POST", "/api/admin/bootstrap", {
        businessName: TENANT_A_NAME,
        currency: "USD",
      });
      expect(bootA.status, JSON.stringify(bootA.body)).toBe(201);
      tenantAId = tenantOf(bootA)["id"] as string;
      publicKeyA = tenantOf(bootA)["publicKey"] as string;
      expect(tenantAId).toMatch(/^[0-9a-f-]{36}$/);
      expect(publicKeyA).toMatch(/^pk_/);

      const bootB = await api(jarB, "POST", "/api/admin/bootstrap", {
        businessName: TENANT_B_NAME,
        currency: "USD",
      });
      expect(bootB.status, JSON.stringify(bootB.body)).toBe(201);
      tenantBId = tenantOf(bootB)["id"] as string;
      publicKeyB = tenantOf(bootB)["publicKey"] as string;
      expect(tenantBId).not.toBe(tenantAId);
      expect(publicKeyB).not.toBe(publicKeyA);
    });

    it("seeds distinct balances + distinctively-ref'd ledger rows (as chaty_admin)", async () => {
      await setBalance(tenantAId!, SEED_BALANCE_A);
      await setBalance(tenantBId!, SEED_BALANCE_B);
      await insertLedger(tenantAId!, 100, "adjustment", LEDGER_REF_A);
      await insertLedger(tenantBId!, 200, "adjustment", LEDGER_REF_B);

      expect(await dbBalance(tenantAId!)).toBe(SEED_BALANCE_A);
      expect(await dbBalance(tenantBId!)).toBe(SEED_BALANCE_B);
    });
  });

  // -------------------------------------------------------------------------
  describe("GET /api/admin/usage is tenant-scoped (SPEC §6 — id-less read)", () => {
    it("each cookie sees ONLY its own balance + a 30-day replies chart", async () => {
      const a = await api(jarA, "GET", "/api/admin/usage");
      const b = await api(jarB, "GET", "/api/admin/usage");
      expect(a.status, JSON.stringify(a.body)).toBe(200);
      expect(b.status, JSON.stringify(b.body)).toBe(200);

      // A reads A's seeded balance, B reads B's — neither can see the other's.
      expect(rec(a.body)["balance"]).toBe(SEED_BALANCE_A);
      expect(rec(b.body)["balance"]).toBe(SEED_BALANCE_B);
      expect(rec(a.body)["balance"]).not.toBe(rec(b.body)["balance"]);

      for (const res of [a, b]) {
        const chart = rec(res.body)["repliesByDay"];
        expect(Array.isArray(chart) && chart.length, "30-day replies chart").toBe(30);
        expect(typeof rec(res.body)["creditsPurchased"]).toBe("number");
        expect(typeof rec(res.body)["creditsUsed"]).toBe("number");
      }
    });
  });

  // -------------------------------------------------------------------------
  describe("GET /api/admin/billing/ledger is tenant-scoped (SPEC §5.2 — id-less read)", () => {
    it("A's ledger shows A's row and never B's, and vice versa", async () => {
      const a = await api(jarA, "GET", "/api/admin/billing/ledger");
      const b = await api(jarB, "GET", "/api/admin/billing/ledger");
      expect(a.status, JSON.stringify(a.body)).toBe(200);
      expect(b.status, JSON.stringify(b.body)).toBe(200);

      const aRows = ledgerItems(a);
      const bRows = ledgerItems(b);
      expect(hasRef(aRows, LEDGER_REF_A), "A must see its own ledger row").toBe(true);
      expect(hasRef(aRows, LEDGER_REF_B), "A must NOT see B's ledger row").toBe(false);
      expect(hasRef(bRows, LEDGER_REF_B), "B must see its own ledger row").toBe(true);
      expect(hasRef(bRows, LEDGER_REF_A), "B must NOT see A's ledger row").toBe(false);

      // Running balance is present per row (SPEC §5.2 balanceAfter).
      for (const row of aRows) expect(typeof row["balanceAfter"]).toBe("number");
    });
  });

  // -------------------------------------------------------------------------
  describe("POST /api/admin/billing/grant is owner + tenant scoped (SPEC §5.2)", () => {
    it("an unauthenticated grant → 401 (owner-scope starts at the session gate)", async () => {
      const res = await api(null, "POST", "/api/admin/billing/grant", { delta: 100 });
      expect(res.status, JSON.stringify(res.body)).toBe(401);
      expect(errorCode(res)).toBe("unauthenticated");
    });

    it("A (owner) grants credits to A ONLY — B's balance + ledger are untouched", async () => {
      const beforeA = await dbBalance(tenantAId!);
      const beforeB = await dbBalance(tenantBId!);

      const res = await api(jarA, "POST", "/api/admin/billing/grant", {
        delta: 250,
        ref: GRANT_REF_A,
      });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(rec(res.body)["granted"]).toBe(true);
      expect(rec(res.body)["balance"]).toBe(beforeA + 250);

      // Provable at the DB: only A moved.
      expect(await dbBalance(tenantAId!)).toBe(beforeA + 250);
      expect(await dbBalance(tenantBId!)).toBe(beforeB);

      // The adjustment shows up in A's ledger and never in B's.
      const aLedger = await api(jarA, "GET", "/api/admin/billing/ledger");
      const bLedger = await api(jarB, "GET", "/api/admin/billing/ledger");
      expect(hasRef(ledgerItems(aLedger), GRANT_REF_A)).toBe(true);
      expect(hasRef(ledgerItems(bLedger), GRANT_REF_A)).toBe(false);
    });
  });

  // -------------------------------------------------------------------------
  describe("widget-settings is tenant-scoped + mass-assignment safe (SPEC §5.4/§15.2)", () => {
    it("A (owner) writes its widget appearance; the GET reflects it + A's embed", async () => {
      const put = await api(jarA, "PUT", "/api/admin/widget-settings", {
        brand_color: WIDGET_BRAND_A,
        welcome_message: WIDGET_WELCOME_A,
        disclosure_text: WIDGET_DISCLOSURE_A,
        ai_disclosure: false,
        suggested_questions: [WIDGET_QUESTION_A],
        allowed_domains: [WIDGET_DOMAIN_A],
      });
      expect(put.status, JSON.stringify(put.body)).toBe(200);
      expect(widgetOf(put)["brandColor"]).toBe(WIDGET_BRAND_A);
      expect(domainsOf(put)).toContain(WIDGET_DOMAIN_A);
      expect(embedOf(put)["publicKey"]).toBe(publicKeyA);

      const get = await api(jarA, "GET", "/api/admin/widget-settings");
      expect(get.status).toBe(200);
      expect(widgetOf(get)["brandColor"]).toBe(WIDGET_BRAND_A);
      expect(widgetOf(get)["welcomeMessage"]).toBe(WIDGET_WELCOME_A);
    });

    it("B's widget-settings GET reflects B's OWN defaults — never A's appearance", async () => {
      const res = await api(jarB, "GET", "/api/admin/widget-settings");
      expect(res.status).toBe(200);
      expect(widgetOf(res)["brandColor"], "B must not inherit A's brand").toBe(DEFAULT_BRAND);
      expect(widgetOf(res)["welcomeMessage"]).not.toBe(WIDGET_WELCOME_A);
      expect(domainsOf(res), "B must not see A's allowed domains").toEqual([]);
      expect(embedOf(res)["publicKey"]).toBe(publicKeyB);
    });

    // The strict whitelist (z.strictObject) must reject the WHOLE request, never
    // strip the privileged key and apply the legit one — §5.4 mass-assignment.
    const probes: Record<string, unknown>[] = [
      { brand_color: "#123123", credit_balance: 999_999 },
      { brand_color: "#123123", creditBalance: 999_999 },
      { brand_color: "#123123", litellm_key: "sk-evil" },
      { brand_color: "#123123", public_key: "pk_live_evil" },
      { brand_color: "#123123", publicKey: "pk_live_evil" },
      { brand_color: "#123123", model: "gpt-5-evil" },
      { brand_color: "#123123", agent_paused: true },
      { brand_color: "#123123", agentPaused: true },
    ];

    it.each(probes.map((p) => [Object.keys(p).join("+"), p] as const))(
      "PUT widget-settings with %s → 400 invalid_body, nothing applied",
      async (_label, body) => {
        const res = await api(jarA, "PUT", "/api/admin/widget-settings", body);
        expect(res.status, JSON.stringify(res.body)).toBe(400);
        expect(errorCode(res)).toBe("invalid_body");
      },
    );

    it("a smuggled tenant_id in the widget-settings PUT is rejected (400)", async () => {
      for (const key of ["tenant_id", "tenantId"]) {
        const res = await api(jarA, "PUT", "/api/admin/widget-settings", {
          brand_color: "#123123",
          [key]: tenantBId,
        });
        expect(res.status, `${key} must be rejected, got ${JSON.stringify(res.body)}`).toBe(400);
        expect(errorCode(res)).toBe("invalid_body");
      }
    });

    it("privileged fields + A's legit brand are provably unchanged after all probes", async () => {
      const balanceBefore = await dbBalance(tenantAId!);

      const tenant = await api(jarA, "GET", "/api/admin/tenant");
      expect(tenant.status).toBe(200);
      const t = tenantOf(tenant);
      expect(t["creditBalance"], "no rejected patch moved the balance").toBe(balanceBefore);
      expect(t["publicKey"]).toBe(publicKeyA);
      expect(t["agentPaused"]).toBe(false);
      const settings = rec(t["settings"]);
      expect(settings["model"]).toBeUndefined();
      expect(settings["litellm_key"]).toBeUndefined();

      // The rejected "#123123" patches never partially applied — A's brand is
      // still the value it legitimately set.
      const widget = await api(jarA, "GET", "/api/admin/widget-settings");
      expect(widgetOf(widget)["brandColor"]).toBe(WIDGET_BRAND_A);
    });
  });

  // -------------------------------------------------------------------------
  describe("GET /v1/widget/config is public, key-authed, and leaks NO secret (§8/§15.3)", () => {
    // The exact frozen public contract (SPEC §6) — the ONLY keys allowed out.
    const ALLOWED_KEYS = new Set([
      "name",
      "brandColor",
      "welcomeMessage",
      "aiDisclosure",
      "disclosureText",
      "suggestedQuestions",
      "launcherPosition",
      "locale",
    ]);
    // Anything that would be a leak — secrets, ids, admin-only + internal fields.
    const FORBIDDEN_KEYS = [
      "litellm_key",
      "litellmKey",
      "credit_balance",
      "creditBalance",
      "public_key",
      "publicKey",
      "settings",
      "allowed_domains",
      "allowedDomains",
      "model",
      "agent_paused",
      "agentPaused",
      "id",
      "tenant_id",
      "tenantId",
    ];

    it("A's key → 200 with ONLY the public appearance keys, reflecting A's config", async () => {
      const res = await api(null, "GET", `/v1/widget/config?key=${encodeURIComponent(publicKeyA!)}`);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const config = rec(res.body);

      // Reflects A's tenant + the appearance A set.
      expect(config["brandColor"]).toBe(WIDGET_BRAND_A);
      expect(config["welcomeMessage"]).toBe(WIDGET_WELCOME_A);
      expect(config["aiDisclosure"]).toBe(false);
      expect(config["disclosureText"]).toBe(WIDGET_DISCLOSURE_A);
      expect(config["suggestedQuestions"]).toEqual([WIDGET_QUESTION_A]);

      // No key outside the frozen public contract — and none of the forbidden set.
      for (const key of Object.keys(config)) {
        expect(ALLOWED_KEYS.has(key), `unexpected key leaked in widget config: ${key}`).toBe(true);
      }
      for (const key of FORBIDDEN_KEYS) {
        expect(config[key], `secret/admin key must be absent: ${key}`).toBeUndefined();
      }
      // The admin-only allowed-domains A set must NOT appear in the public config.
      expect(JSON.stringify(config)).not.toContain(WIDGET_DOMAIN_A);
    });

    it("B's key → B's own default config, never A's brand (per-key tenant scoping)", async () => {
      const res = await api(null, "GET", `/v1/widget/config?key=${encodeURIComponent(publicKeyB!)}`);
      expect(res.status).toBe(200);
      expect(rec(res.body)["brandColor"]).toBe(DEFAULT_BRAND);
      expect(rec(res.body)["brandColor"]).not.toBe(WIDGET_BRAND_A);
    });

    it("an unknown key → 401 unknown_key", async () => {
      const res = await api(null, "GET", `/v1/widget/config?key=pk_unknown_${runNonce}`);
      expect(res.status, JSON.stringify(res.body)).toBe(401);
      expect(errorCode(res)).toBe("unknown_key");
    });

    it("a missing key → 401 unknown_key (never a default/leaked config)", async () => {
      const res = await api(null, "GET", "/v1/widget/config");
      expect(res.status, JSON.stringify(res.body)).toBe(401);
      expect(errorCode(res)).toBe("unknown_key");
    });

    it("OPTIONS preflight → 204 with permissive read CORS", async () => {
      const res = await api(null, "OPTIONS", "/v1/widget/config");
      expect(res.status).toBe(204);
      expect(res.headers.get("access-control-allow-origin")).toBe("*");
    });
  });

  // -------------------------------------------------------------------------
  describe("POST /webhooks/stripe — signature-authed + idempotent (SPEC §5.2/§14.5)", () => {
    // A verified checkout.session.completed for tenant A buying the 'starter' pack.
    const sessionId = `cs_iso_${runNonce}`;
    const eventId = `evt_iso_${runNonce}`;
    const STARTER_CREDITS = 500;
    let rawBody = "";

    it("builds a checkout.session.completed event for A (starter pack)", () => {
      const event = {
        id: eventId,
        object: "event",
        type: "checkout.session.completed",
        data: {
          object: {
            id: sessionId,
            object: "checkout.session",
            payment_status: "paid",
            metadata: { tenant_id: tenantAId, pack_id: "starter", credits: String(STARTER_CREDITS) },
          },
        },
      };
      rawBody = JSON.stringify(event);
      expect(rawBody).toContain(sessionId);
    });

    it("a MISSING signature → 400 missing_signature (no credit granted)", async () => {
      const before = await dbBalance(tenantAId!);
      const res = await postWebhook(rawBody, null);
      expect(res.status, JSON.stringify(res.body)).toBe(400);
      expect(errorCode(res)).toBe("missing_signature");
      expect(await dbBalance(tenantAId!)).toBe(before);
    });

    it("a BAD signature → 400 invalid_signature (no credit granted)", async () => {
      const before = await dbBalance(tenantAId!);
      const badSig = `t=${Math.floor(Date.now() / 1000)},v1=${"0".repeat(64)}`;
      const res = await postWebhook(rawBody, badSig);
      expect(res.status, JSON.stringify(res.body)).toBe(400);
      expect(errorCode(res)).toBe("invalid_signature");
      expect(await dbBalance(tenantAId!)).toBe(before);
    });

    it("a VALID signature credits A exactly once; B is never touched", async () => {
      const beforeA = await dbBalance(tenantAId!);
      const beforeB = await dbBalance(tenantBId!);

      const res = await postWebhook(rawBody, stripeSignature(rawBody, STRIPE_WEBHOOK_SECRET));
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(rec(res.body)["received"]).toBe(true);
      expect(rec(res.body)["credited"]).toBe(true);
      expect(rec(res.body)["deduped"]).toBe(false);

      expect(await dbBalance(tenantAId!)).toBe(beforeA + STARTER_CREDITS);
      expect(await dbBalance(tenantBId!)).toBe(beforeB);
      expect(await purchaseCount(tenantAId!, sessionId)).toBe(1);
    });

    it("the SAME event_id delivered again is deduped → still exactly one grant", async () => {
      const beforeA = await dbBalance(tenantAId!);

      // Fresh signature (new timestamp), identical event id + session id.
      const res = await postWebhook(rawBody, stripeSignature(rawBody, STRIPE_WEBHOOK_SECRET));
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(rec(res.body)["deduped"]).toBe(true);
      expect(rec(res.body)["credited"]).toBe(false);

      // No second credit, no second purchase row.
      expect(await dbBalance(tenantAId!)).toBe(beforeA);
      expect(await purchaseCount(tenantAId!, sessionId)).toBe(1);
    });
  });
});

// ---------------------------------------------------------------------------
// WEBHOOKS route inventory guard — pure filesystem, runs even under
// CHATY_SKIP_HTTP=1 and even if the server never boots. Neither http.test.ts
// (api/admin) nor http-chat.test.ts (api + v1) scans app/webhooks, so THIS guard
// owns it: a new provider webhook (telegram/meta/…) cannot ship without landing
// in COVERED_WEBHOOKS with real isolation coverage above it.
// ---------------------------------------------------------------------------
describe("webhook route inventory guard (apps/web/src/app/webhooks)", () => {
  const WEBHOOKS_DIR = path.join(REPO_ROOT, "apps/web/src/app/webhooks");
  const discovered = discoverRoutes(WEBHOOKS_DIR, "/webhooks");
  const discoveredKeys = discovered.map((e) => `${e.method} ${e.route}`);

  /** Every webhook (method, route) with signature + idempotency coverage above. */
  const COVERED_WEBHOOKS = [
    "POST /webhooks/stripe",
    // Platform Telegram bot (SPEC §11.3/§14.4): the secret_token gate + the dual
    // callback authorization (unlinked user / cross-tenant member / chat_mismatch
    // rejected; only the order-tenant's linked member from a registered chat may
    // transition it) + the single-use member-link nonce are driven end-to-end over
    // this webhook — no real bot — in http-orders.test.ts.
    "POST /webhooks/telegram/platform",
    // phase 3 (SPEC §11.1) customer channels. Signature/secret rejection + the
    // unknown-connection 404 + the dormant Meta-gated no-op are driven end-to-end
    // in http-channels.test.ts:
    //  - the per-connection Telegram customer bot: missing/bad secret_token → 401,
    //    the real per-connection secret → 200 no-op, an unknown connection id → 404;
    //  - the shared Meta webhook (Messenger/Instagram): missing/bad
    //    X-Hub-Signature-256 → 401, the GET subscription handshake (200 challenge /
    //    403 bad token), a valid signature accepted;
    //  - the WhatsApp webhook is DORMANT (Meta app-review): a clean 503/403 no-op.
    "POST /webhooks/telegram/[connectionId]",
    "GET /webhooks/meta",
    "POST /webhooks/meta",
    "GET /webhooks/whatsapp",
    "POST /webhooks/whatsapp",
  ];

  it("finds the webhook surface on disk (sanity floor)", () => {
    // 7 handlers as of phase 3 (stripe + telegram/platform + the phase-3 customer
    // channel webhooks: telegram/[connectionId], meta GET/POST, whatsapp GET/POST)
    // — an empty/renamed directory must fail loudly, not vacuously pass the
    // coverage comparison below.
    expect(discoveredKeys.length).toBeGreaterThanOrEqual(1);
  });

  it("every webhook route on disk is covered by this matrix", () => {
    const covered = new Set(COVERED_WEBHOOKS);
    const uncovered = discoveredKeys.filter((key) => !covered.has(key));
    expect(
      uncovered,
      `webhook route(s) NOT covered by the isolation matrix — add signature/idempotency ` +
        `coverage (and a COVERED_WEBHOOKS entry) in tests/isolation/http-billing.test.ts ` +
        `before shipping: ${uncovered.join(", ")}`,
    ).toEqual([]);
  });

  it("no stale covered entries (every covered webhook still exists on disk)", () => {
    const onDisk = new Set(discoveredKeys);
    const stale = COVERED_WEBHOOKS.filter((key) => !onDisk.has(key));
    expect(
      stale,
      `COVERED_WEBHOOKS entries for routes that no longer exist — remove them: ${stale.join(", ")}`,
    ).toEqual([]);
  });

  it("covered list has no duplicates", () => {
    expect(new Set(COVERED_WEBHOOKS).size).toBe(COVERED_WEBHOOKS.length);
  });
});
