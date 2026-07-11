/**
 * HTTP-level cross-tenant matrix for the PHASE-3 channel + catalog surface
 * (SPEC §11.1 customer channels · §11.2 catalog sync · §14.6 credential
 * encryption). The companion of http.test.ts (admin CRUD), http-chat.test.ts
 * (widget/agent), and http-billing.test.ts (money + the webhook inventory guard);
 * THIS file owns the isolation proof for the connection-management admin routes,
 * the credential-secret boundary, the per-connection channel webhooks, and the
 * at-rest credential-encryption round-trip.
 *
 * Everything goes through the REAL stack booted on :3100 against chaty_test:
 * better-auth signup → session cookies → Next route handlers → guard.ts →
 * @chaty/core connect/list/sync services → withTenant/RLS. The model runs KEYLESS
 * (MODEL_PROVIDER=mock) exactly like the sibling suites. This server also carries
 * a DUMMY Meta app secret + verify token (per-suite env; no real Meta, no
 * network) so the /webhooks/meta signature gate can be exercised instead of the
 * key-gated 503. CREDENTIAL_MASTER_KEY is inherited from the loaded .env, so the
 * test process and the server encrypt/decrypt under the SAME §14.6 key.
 *
 * The matrix (SPEC §3 item 4 — foreign must be indistinguishable from
 * nonexistent — applied to §11.1/§11.2/§14.6):
 *   - two tenants A/B provisioned through the real auth + bootstrap routes;
 *   - CATALOG: A connects a WooCommerce store (network-free — connect only
 *     encrypts + stores); B's list is empty, A's connection id is a uniform 404
 *     to B's disconnect AND to B's "Sync now", A's own "Sync now" enqueues (202),
 *     and a smuggled tenant_id in the connect body binds to the SESSION tenant
 *     (server-authoritative), never the smuggled one;
 *   - §14.6 NO-LEAK: the catalog list decrypts server-side ONLY to build a masked
 *     hint — the plaintext consumer SECRET never appears in the response, and the
 *     raw `credentials`/`consumerSecret` fields are absent;
 *   - CHANNELS: a WhatsApp connection seeded for A (dormant, Meta-gated) is
 *     invisible to B, a uniform 404 to B's disconnect, and its stored secret never
 *     leaks through A's own list (the list never even selects the credential
 *     column);
 *   - the per-connection TELEGRAM customer webhook rejects a missing/bad
 *     secret_token (401) and an unknown connection id (404) BEFORE any write, and
 *     accepts the real per-connection secret (200 no-op on a message-less update);
 *   - the shared META webhook rejects a missing/bad X-Hub-Signature-256 (401),
 *     honours the GET subscription handshake (200 challenge / 403 bad token), and
 *     the dormant WhatsApp webhook is a clean no-op (503/403), never a crash;
 *   - §14.6 AT REST: a credential encrypted with the AES-256-GCM helper survives a
 *     real jsonb round-trip through channel_connections / catalog_connections —
 *     the column holds CIPHERTEXT (never the plaintext), decrypt recovers the
 *     original, and a tampered blob fails authentication.
 *
 * Fast-skip: CHATY_SKIP_HTTP=1 skips the server-backed blocks; the at-rest
 * credential round-trip (DB + @chaty/core only, no server) always runs. Tagged
 * describe.sequential: later blocks consume state (tenants, connections) created
 * by earlier ones.
 */
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  api,
  BASE_URL,
  CookieJar,
  startWebServer,
  type ApiResponse,
  type WebServer,
} from "./http-helpers.js";
import { adminPool } from "./helpers.js";
import { TENANT_A } from "./fixtures.js";
import { CredentialCryptoError, decryptCredential, encryptCredential } from "@chaty/core";

const SKIP_HTTP = process.env["CHATY_SKIP_HTTP"] === "1";
const httpDescribe = SKIP_HTTP ? describe.skip : describe.sequential;

/** Valid-but-nonexistent uuid for the foreign/unknown-id probes. */
const FALLBACK_UUID = "00000000-0000-4000-8000-000000000000";

// --- per-run actors (unique emails: watch-mode re-runs must not collide) ---
const runNonce = randomUUID().slice(0, 8);
const PASSWORD = "correct-horse-battery";
const jarA = new CookieJar();
const jarB = new CookieJar();
const emailA = `channels-a-${runNonce}@isolation.test`;
const emailB = `channels-b-${runNonce}@isolation.test`;

// --- Meta app-level secrets (DUMMY, per-suite server env — no real Meta call) ---
const META_APP_SECRET = `iso-meta-app-secret-${runNonce}`;
const META_WEBHOOK_VERIFY_TOKEN = `iso-meta-verify-${runNonce}`;

// --- known plaintext secrets: a leak of ANY of these into a response is a bug ---
const WOO_CONSUMER_SECRET = `WOO-SECRET-${runNonce}`;
const WOO_CONSUMER_KEY = `ck_iso_${runNonce}`;
const WOO_STORE_URL = `https://a-shop-${runNonce}.example.com`;
const WA_ACCESS_TOKEN = `WA-SECRET-${runNonce}`;
const WA_PHONE_NUMBER_ID = `wa_phone_${runNonce}`;

// --- state produced by earlier blocks, consumed by later ones ---
let tenantAId: string | undefined;
let tenantBId: string | undefined;
let catalogAId: string | undefined;
let channelAId: string | undefined;

// --- tiny unknown-body accessors (route responses are untyped JSON) ---
const rec = (v: unknown): Record<string, unknown> =>
  typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
const errorCode = (res: { body: unknown }): unknown => rec(res.body)["error"];
const tenantOf = (res: { body: unknown }): Record<string, unknown> => rec(rec(res.body)["tenant"]);
const itemsOf = (res: { body: unknown }): Record<string, unknown>[] => {
  const items = rec(res.body)["items"];
  return Array.isArray(items) ? items.map(rec) : [];
};

// ---------------------------------------------------------------------------
// Raw HTTP for the webhooks — the JSON cookie-jar api() helper cannot control
// the exact request bytes a signature is computed over, nor add the provider
// signature/secret headers. Mirrors http-billing.test.ts's postWebhook.
// ---------------------------------------------------------------------------
async function requestRaw(
  method: string,
  pathname: string,
  rawBody: string | null,
  headers: Record<string, string> = {},
): Promise<ApiResponse> {
  const init: RequestInit = {
    method,
    headers,
    redirect: "manual",
    signal: AbortSignal.timeout(20_000),
  };
  if (rawBody !== null) init.body = rawBody;
  const res = await fetch(`${BASE_URL}${pathname}`, init);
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

/** Meta's X-Hub-Signature-256: sha256=HMAC-SHA256(appSecret, rawBody). */
function metaSignature(rawBody: string, appSecret: string): string {
  return "sha256=" + createHmac("sha256", appSecret).update(rawBody, "utf8").digest("hex");
}

/**
 * Seed one channel_connections row directly as chaty_admin (the real Telegram
 * connect path makes a live getMe/setWebhook call this offline suite can't make;
 * seeding the ENCRYPTED credential exercises the same at-rest storage). Mirrors
 * fixtures.ts: the credential blob is stored as a jsonb string scalar.
 */
async function seedChannelConnection(
  tenantId: string,
  platform: string,
  externalRef: string,
  creds: Record<string, unknown>,
  status: string,
): Promise<string> {
  const id = randomUUID();
  const cipher = encryptCredential(creds);
  await adminPool().query(
    `insert into channel_connections (id, tenant_id, platform, credentials, external_ref, status)
     values ($1, $2, $3, $4, $5, $6)`,
    [id, tenantId, platform, JSON.stringify(cipher), externalRef, status],
  );
  return id;
}

let server: WebServer | undefined;

httpDescribe("phase-3 channels + catalog HTTP matrix (real app on :3100, chaty_test)", () => {
  beforeAll(async () => {
    // The Meta app secret + verify token open the /webhooks/meta signature +
    // handshake gates on THIS server only (each startWebServer builds its own env,
    // so the other suites' meta-dormant behaviour is unaffected).
    server = await startWebServer({ META_APP_SECRET, META_WEBHOOK_VERIFY_TOKEN });
  }, 150_000);

  afterAll(async () => {
    await server?.stop();
  }, 30_000);

  // -------------------------------------------------------------------------
  describe("signup + bootstrap through the real auth routes", () => {
    it("signs up A and B and provisions their tenants", async () => {
      const signupA = await api(jarA, "POST", "/api/auth/sign-up/email", {
        name: "Channels User A",
        email: emailA,
        password: PASSWORD,
      });
      expect(signupA.status, JSON.stringify(signupA.body)).toBe(200);
      const signupB = await api(jarB, "POST", "/api/auth/sign-up/email", {
        name: "Channels User B",
        email: emailB,
        password: PASSWORD,
      });
      expect(signupB.status, JSON.stringify(signupB.body)).toBe(200);

      const bootA = await api(jarA, "POST", "/api/admin/bootstrap", {
        businessName: "Channels Isolation A",
        currency: "USD",
      });
      expect(bootA.status, JSON.stringify(bootA.body)).toBe(201);
      tenantAId = tenantOf(bootA)["id"] as string;
      expect(tenantAId).toMatch(/^[0-9a-f-]{36}$/);

      const bootB = await api(jarB, "POST", "/api/admin/bootstrap", {
        businessName: "Channels Isolation B",
        currency: "GEL",
      });
      expect(bootB.status, JSON.stringify(bootB.body)).toBe(201);
      tenantBId = tenantOf(bootB)["id"] as string;
      expect(tenantBId).not.toBe(tenantAId);

      // §11.5 phase-4: the catalog/channel CONNECT routes are now gated by the
      // entitlement middleware, and a freshly-bootstrapped tenant defaults to the
      // 'trial' plan (no store integrations). This suite exercises the CONNECT +
      // credential-isolation mechanics — NOT plan gating (that lives in
      // http-plans.test.ts) — so put both tenants on 'pro' (all integrations +
      // channels, high limits) directly on the RLS-exempt tenants root. Without
      // this, A's WooCommerce and B's Shopify connects below would 403 plan_limit.
      await adminPool().query(`update tenants set plan = 'pro' where id = any($1::uuid[])`, [
        [tenantAId, tenantBId],
      ]);
    });
  });

  // -------------------------------------------------------------------------
  describe("catalog connections cross-tenant + no-secret-leak + sync (§11.2/§14.6)", () => {
    it("A connects a WooCommerce store (encrypt + store, no live call)", async () => {
      const res = await api(jarA, "POST", "/api/admin/catalog", {
        platform: "woocommerce",
        storeUrl: WOO_STORE_URL,
        consumerKey: WOO_CONSUMER_KEY,
        consumerSecret: WOO_CONSUMER_SECRET,
      });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      catalogAId = rec(res.body)["id"] as string;
      expect(catalogAId).toMatch(/^[0-9a-f-]{36}$/);
      expect(rec(res.body)["platform"]).toBe("woocommerce");
    });

    it("A's catalog list shows the store with a MASKED hint — the consumer secret never leaks", async () => {
      const res = await api(jarA, "GET", "/api/admin/catalog");
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const items = itemsOf(res);
      const own = items.find((c) => c["id"] === catalogAId);
      expect(own, "A must see its own catalog connection").toBeDefined();
      expect(own?.["platform"]).toBe("woocommerce");

      // §14.6: the plaintext consumer SECRET must never appear anywhere in the
      // response, and the raw credential/secret fields must be absent.
      const raw = JSON.stringify(res.body);
      expect(raw, "the consumer secret must never leave the server").not.toContain(WOO_CONSUMER_SECRET);
      expect(raw).not.toContain("consumerSecret");
      expect(raw).not.toContain("credentials");

      // Only the masked, secret-free hint (storeUrl + a masked key prefix).
      const hint = rec(own?.["credentialHint"]);
      expect(hint["storeUrl"]).toBe(WOO_STORE_URL);
      expect(String(hint["consumerKey"])).not.toBe(WOO_CONSUMER_KEY); // masked, not verbatim
      expect(String(hint["consumerKey"])).toContain("…");
    });

    it("GET /api/admin/catalog under B is list-scoped empty — A's store invisible", async () => {
      const res = await api(jarB, "GET", "/api/admin/catalog");
      expect(res.status).toBe(200);
      expect(itemsOf(res), "tenant B must start with no catalog connections").toEqual([]);
    });

    it("DELETE A's catalog connection under B → 404, and A's connection survives", async () => {
      const del = await api(jarB, "DELETE", `/api/admin/catalog/${catalogAId}`);
      expect(del.status, JSON.stringify(del.body)).toBe(404);
      expect(errorCode(del)).toBe("not_found");

      const own = await api(jarA, "GET", "/api/admin/catalog");
      expect(itemsOf(own).some((c) => c["id"] === catalogAId), "A's connection must be intact").toBe(true);
    });

    it("POST 'Sync now' on A's connection under B → 404 (a tenant can only sync its OWN store)", async () => {
      const res = await api(jarB, "POST", `/api/admin/catalog/${catalogAId}/sync`);
      expect(res.status, JSON.stringify(res.body)).toBe(404);
      expect(errorCode(res)).toBe("not_found");
    });

    it("POST 'Sync now' on an unknown connection under A → 404", async () => {
      const res = await api(jarA, "POST", `/api/admin/catalog/${FALLBACK_UUID}/sync`);
      expect(res.status, JSON.stringify(res.body)).toBe(404);
    });

    it("A can 'Sync now' its OWN connection → 202 enqueued", async () => {
      const res = await api(jarA, "POST", `/api/admin/catalog/${catalogAId}/sync`);
      expect(res.status, JSON.stringify(res.body)).toBe(202);
      expect(rec(res.body)["enqueued"]).toBe(true);
      expect(rec(res.body)["platform"]).toBe("woocommerce");
    });

    it("a smuggled tenant_id in B's connect body binds to B (server-authoritative), never A", async () => {
      // z.object strips unknown keys; the tenant is taken from the session
      // (requireTenant), so a smuggled tenant_id can neither create under A nor
      // collide with A's catalog.
      const res = await api(jarB, "POST", "/api/admin/catalog", {
        platform: "shopify",
        shop: `b-store-${runNonce}.myshopify.com`,
        accessToken: `shpat_iso_${runNonce}`,
        tenant_id: tenantAId,
        tenantId: tenantAId,
      });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      const smuggledId = rec(res.body)["id"] as string;

      // The new connection is B's — it appears under B and never under A.
      const aList = await api(jarA, "GET", "/api/admin/catalog");
      expect(itemsOf(aList).some((c) => c["id"] === smuggledId), "B's store must never land in A's catalog").toBe(false);
      const bList = await api(jarB, "GET", "/api/admin/catalog");
      expect(itemsOf(bList).some((c) => c["id"] === smuggledId), "the store must belong to B").toBe(true);
    });
  });

  // -------------------------------------------------------------------------
  describe("channel connections cross-tenant + no-secret-leak (§11.1/§14.6)", () => {
    it("seed: A gets a WhatsApp connection (dormant, Meta-gated) with an ENCRYPTED token", async () => {
      channelAId = await seedChannelConnection(
        tenantAId!,
        "whatsapp",
        WA_PHONE_NUMBER_ID,
        { accessToken: WA_ACCESS_TOKEN, phoneNumberId: WA_PHONE_NUMBER_ID },
        "pending_review",
      );
      expect(channelAId).toMatch(/^[0-9a-f-]{36}$/);
    });

    it("A's channel list shows the connection WITHOUT the credential — no token leaks", async () => {
      const res = await api(jarA, "GET", "/api/admin/channels");
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const own = itemsOf(res).find((c) => c["id"] === channelAId);
      expect(own, "A must see its own channel connection").toBeDefined();
      expect(own?.["platform"]).toBe("whatsapp");
      expect(own?.["externalRef"]).toBe(WA_PHONE_NUMBER_ID);
      expect(own?.["dormant"], "whatsapp is a Meta-gated dormant channel").toBe(true);

      // §14.6: the access token must never appear, and no credential column is exposed.
      const raw = JSON.stringify(res.body);
      expect(raw, "the access token must never leave the server").not.toContain(WA_ACCESS_TOKEN);
      expect(raw).not.toContain("credentials");
      expect(raw).not.toContain("accessToken");
    });

    it("GET /api/admin/channels under B is list-scoped empty — A's channel invisible", async () => {
      const res = await api(jarB, "GET", "/api/admin/channels");
      expect(res.status).toBe(200);
      expect(itemsOf(res), "tenant B must start with no channel connections").toEqual([]);
    });

    it("DELETE A's channel connection under B → 404, and A's connection survives", async () => {
      const del = await api(jarB, "DELETE", `/api/admin/channels/${channelAId}`);
      expect(del.status, JSON.stringify(del.body)).toBe(404);
      expect(errorCode(del)).toBe("not_found");

      const own = await api(jarA, "GET", "/api/admin/channels");
      expect(itemsOf(own).some((c) => c["id"] === channelAId), "A's channel must be intact").toBe(true);
    });

    it("DELETE A's OWN channel connection under A → 200 (marked disabled, no live call)", async () => {
      const del = await api(jarA, "DELETE", `/api/admin/channels/${channelAId}`);
      expect(del.status, JSON.stringify(del.body)).toBe(200);
      expect(rec(del.body)["ok"]).toBe(true);

      // The row is kept (history stays attributable) but is now disabled.
      const own = await api(jarA, "GET", "/api/admin/channels");
      const row = itemsOf(own).find((c) => c["id"] === channelAId);
      expect(row?.["status"]).toBe("disabled");
    });
  });

  // -------------------------------------------------------------------------
  describe("telegram customer webhook — per-connection secret + unknown id (§11.1)", () => {
    const secretToken = `iso${randomBytes(24).toString("hex")}`; // [0-9a-f] ⊂ Telegram's allowed set
    let connId: string | undefined;

    it("seed: A gets an ACTIVE telegram customer bot with its per-connection secret", async () => {
      connId = await seedChannelConnection(
        tenantAId!,
        "telegram",
        `iso_bot_${runNonce}`,
        { botToken: `999999:iso-${runNonce}`, secretToken },
        "active",
      );
      expect(connId).toMatch(/^[0-9a-f-]{36}$/);
    });

    it("a MISSING secret_token header → 401 invalid_secret (before any write)", async () => {
      const res = await requestRaw("POST", `/webhooks/telegram/${connId}`, JSON.stringify({ update_id: 9001 }), {
        "content-type": "application/json",
      });
      expect(res.status, JSON.stringify(res.body)).toBe(401);
      expect(errorCode(res)).toBe("invalid_secret");
    });

    it("a WRONG secret_token header → 401 invalid_secret", async () => {
      const res = await requestRaw("POST", `/webhooks/telegram/${connId}`, JSON.stringify({ update_id: 9002 }), {
        "content-type": "application/json",
        "x-telegram-bot-api-secret-token": "not-the-secret",
      });
      expect(res.status, JSON.stringify(res.body)).toBe(401);
      expect(errorCode(res)).toBe("invalid_secret");
    });

    it("the CORRECT secret_token is accepted → 200 no-op on a message-less update (secret proven live, no agent)", async () => {
      const res = await requestRaw("POST", `/webhooks/telegram/${connId}`, JSON.stringify({ update_id: 9003 }), {
        "content-type": "application/json",
        "x-telegram-bot-api-secret-token": secretToken,
      });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(rec(res.body)["ok"]).toBe(true);
      expect(rec(res.body)["ignored"]).toBe("no_message");
    });

    it("an UNKNOWN connection id → 404 connection_not_found (foreign == nonexistent)", async () => {
      const res = await requestRaw("POST", `/webhooks/telegram/${randomUUID()}`, JSON.stringify({ update_id: 9004 }), {
        "content-type": "application/json",
        "x-telegram-bot-api-secret-token": secretToken,
      });
      expect(res.status, JSON.stringify(res.body)).toBe(404);
      expect(errorCode(res)).toBe("connection_not_found");
    });
  });

  // -------------------------------------------------------------------------
  describe("meta webhook — X-Hub-Signature-256 + subscription handshake (§11.1)", () => {
    it("GET handshake echoes hub.challenge for the correct verify token → 200", async () => {
      const challenge = `iso-meta-challenge-${runNonce}`;
      const q = new URLSearchParams({
        "hub.mode": "subscribe",
        "hub.verify_token": META_WEBHOOK_VERIFY_TOKEN,
        "hub.challenge": challenge,
      });
      const res = await requestRaw("GET", `/webhooks/meta?${q.toString()}`, null);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body).toBe(challenge);
    });

    it("GET handshake with a WRONG verify token → 403 (no challenge echoed)", async () => {
      const q = new URLSearchParams({
        "hub.mode": "subscribe",
        "hub.verify_token": "wrong-token",
        "hub.challenge": "should-not-echo",
      });
      const res = await requestRaw("GET", `/webhooks/meta?${q.toString()}`, null);
      expect(res.status, JSON.stringify(res.body)).toBe(403);
    });

    it("POST with a MISSING signature → 401 invalid_signature", async () => {
      const res = await requestRaw("POST", "/webhooks/meta", JSON.stringify({ object: "page" }), {
        "content-type": "application/json",
      });
      expect(res.status, JSON.stringify(res.body)).toBe(401);
      expect(errorCode(res)).toBe("invalid_signature");
    });

    it("POST with a BAD signature → 401 invalid_signature", async () => {
      const res = await requestRaw("POST", "/webhooks/meta", JSON.stringify({ object: "page" }), {
        "content-type": "application/json",
        "x-hub-signature-256": "sha256=" + "0".repeat(64),
      });
      expect(res.status, JSON.stringify(res.body)).toBe(401);
      expect(errorCode(res)).toBe("invalid_signature");
    });

    it("POST with a VALID signature passes the gate → 200 (positive control; unknown object ignored)", async () => {
      const rawBody = JSON.stringify({ object: `iso-unknown-${runNonce}` });
      const res = await requestRaw("POST", "/webhooks/meta", rawBody, {
        "content-type": "application/json",
        "x-hub-signature-256": metaSignature(rawBody, META_APP_SECRET),
      });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(rec(res.body)["ignored"]).toBe("unknown_object");
    });
  });

  // -------------------------------------------------------------------------
  describe("whatsapp webhook — dormant Meta-gated channel is a clean no-op (§11.1)", () => {
    it("POST while the adapter is unarmed → 503 whatsapp_not_available (no crash)", async () => {
      const res = await requestRaw("POST", "/webhooks/whatsapp", "{}", {
        "content-type": "application/json",
      });
      expect(res.status, JSON.stringify(res.body)).toBe(503);
      expect(errorCode(res)).toBe("whatsapp_not_available");
    });

    it("GET handshake while dormant → 403 (refused, never a leaked default)", async () => {
      const q = new URLSearchParams({
        "hub.mode": "subscribe",
        "hub.verify_token": "anything",
        "hub.challenge": "nope",
      });
      const res = await requestRaw("GET", `/webhooks/whatsapp?${q.toString()}`, null);
      expect(res.status).toBe(403);
    });
  });
});

// ---------------------------------------------------------------------------
// §14.6 credential encryption AT REST — DB + @chaty/core only (no server), so it
// runs even under CHATY_SKIP_HTTP=1. Proves the full round trip through the real
// jsonb credential columns: the column stores CIPHERTEXT (never the plaintext),
// decrypt recovers the original, and a tampered blob fails authentication. The
// tenant is the globalSetup-seeded TENANT_A; every row is cleaned up in afterAll
// (platforms chosen to never collide with the rls.test.ts fixtures for A).
// ---------------------------------------------------------------------------
describe("credential encryption round-trips at rest (§14.6 — integration)", () => {
  const secret = `AT-REST-SECRET-${randomUUID()}`;
  const channelCreds = { botToken: `999:${secret}`, secretToken: randomBytes(16).toString("hex") };
  const catalogCreds = { storeUrl: "https://atrest.example.com", consumerKey: "ck_atrest", consumerSecret: secret };
  const channelId = randomUUID();
  const catalogId = randomUUID();

  afterAll(async () => {
    await adminPool()
      .query(`delete from channel_connections where id = $1`, [channelId])
      .catch(() => {});
    await adminPool()
      .query(`delete from catalog_connections where id = $1`, [catalogId])
      .catch(() => {});
  });

  it("channel_connections stores ciphertext, not plaintext, and decrypts to the original", async () => {
    const cipher = encryptCredential(channelCreds);
    expect(cipher.startsWith("v1:"), "versioned envelope").toBe(true);
    expect(cipher, "the blob itself must not embed the plaintext").not.toContain(secret);

    await adminPool().query(
      `insert into channel_connections (id, tenant_id, platform, credentials, external_ref, status)
       values ($1, $2, 'whatsapp', $3, $4, 'active')`,
      [channelId, TENANT_A.tenantId, JSON.stringify(cipher), `atrest-${channelId.slice(0, 8)}`],
    );

    // The raw jsonb text stored in the column must be ciphertext — no plaintext at rest.
    const rawRes = await adminPool().query<{ c: string }>(
      `select credentials::text as c from channel_connections where id = $1`,
      [channelId],
    );
    const storedText = rawRes.rows[0]?.c ?? "";
    expect(storedText, "the DB column must hold ciphertext, never the secret").not.toContain(secret);
    expect(storedText).toContain("v1:");

    // Read the jsonb value back (a string scalar) and decrypt → the original object.
    const valRes = await adminPool().query<{ credentials: unknown }>(
      `select credentials from channel_connections where id = $1`,
      [channelId],
    );
    const blob = valRes.rows[0]?.credentials;
    expect(typeof blob).toBe("string");
    expect(decryptCredential(blob as string)).toEqual(channelCreds);
  });

  it("catalog_connections round-trips the same way (ciphertext at rest, exact recovery)", async () => {
    const cipher = encryptCredential(catalogCreds);
    await adminPool().query(
      `insert into catalog_connections (id, tenant_id, platform, credentials, currency, status)
       values ($1, $2, 'cscart', $3, 'USD', 'active')`,
      [catalogId, TENANT_A.tenantId, JSON.stringify(cipher)],
    );

    const rawRes = await adminPool().query<{ c: string }>(
      `select credentials::text as c from catalog_connections where id = $1`,
      [catalogId],
    );
    expect(rawRes.rows[0]?.c ?? "", "the DB column must hold ciphertext").not.toContain(secret);

    const valRes = await adminPool().query<{ credentials: unknown }>(
      `select credentials from catalog_connections where id = $1`,
      [catalogId],
    );
    expect(decryptCredential(valRes.rows[0]?.credentials as string)).toEqual(catalogCreds);
  });

  it("a tampered stored blob fails authentication (never returns unverified plaintext)", () => {
    const cipher = encryptCredential(channelCreds);
    const packed = Buffer.from(cipher.slice(3), "base64");
    const last = packed.length - 1;
    packed.writeUInt8(packed.readUInt8(last) ^ 0x01, last); // flip one ciphertext byte
    const tampered = `v1:${packed.toString("base64")}`;

    expect(() => decryptCredential(tampered)).toThrow(CredentialCryptoError);
    try {
      decryptCredential(tampered);
    } catch (err) {
      expect((err as CredentialCryptoError).code).toBe("auth_failed");
    }
  });

  it("a wrong-key decrypt of a stored blob fails authentication", () => {
    const cipher = encryptCredential(catalogCreds);
    const wrongKey = randomBytes(32);
    expect(() => decryptCredential(cipher, { key: wrongKey })).toThrow(CredentialCryptoError);
  });
});
