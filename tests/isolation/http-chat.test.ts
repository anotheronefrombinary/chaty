/**
 * HTTP-level cross-tenant matrix for the WEEK-3 AGENT surface — the widget chat
 * loop (/v1/*), the admin playground, business facts, and a full-API route
 * inventory guard. The companion of http.test.ts (admin CRUD matrix); this file
 * owns the public /v1 widget endpoints + the §14.2 playground.
 *
 * Everything goes through the REAL stack booted on :3100 against chaty_test:
 * better-auth signup → session cookies → Next route handlers → guard.ts / the
 * anon-token HMAC → @/lib/chat (abuse gate → atomic reservation → runAgent) →
 * withTenant/RLS. The model runs KEYLESS: MODEL_PROVIDER=mock (deterministic
 * scripted LanguageModelV2) + EMBEDDINGS_PROVIDER=fake, forced in the child env
 * by http-helpers.ts. A greeting ("hi") takes the smalltalk path → a served,
 * grounded reply, so the whole loop (and the credit charge) is exercised with
 * no LiteLLM key.
 *
 * The matrix (SPEC §3 item 4 — foreign must be indistinguishable from
 * nonexistent — applied to §4/§14.1/§14.2/§16.1):
 *   - two tenants A/B provisioned through the real auth + bootstrap routes,
 *     each seeded with credits directly as chaty_admin (bootstrap grants 0);
 *   - A's publicKey + an anonToken minted FOR A can chat and gets a served
 *     stream; the anon token is HMAC-bound to ONE tenant, so B's token on A's
 *     publicKey (and A's token on B's) → 401 bad_token;
 *   - A's conversationId presented under B → 403 (cross-tenant IDOR), and under
 *     a DIFFERENT visitor of A → 403 (within-tenant IDOR); RLS + the anon's
 *     end_user ownership make A's conversation invisible either way;
 *   - credit reservation is OBSERVABLE: each served widget turn decrements A's
 *     balance by exactly one (checked via GET /api/admin/tenant AND the ledger),
 *     B's balance is never touched, and the pre-reservation 401/403 probes spend
 *     nothing;
 *   - the §14.2 playground requires a session, is tenant-scoped (B cannot thread
 *     onto A's playground conversation and never sees A's messages), and has NO
 *     credit involvement (a playground turn does not move the balance);
 *   - business_facts are keyed on (tenant_id, key) with NO id in the URL, so
 *     cross-tenant isolation shows up as invisibility: A's fact never appears
 *     under B, and same-key writes never collide (§16.1 truth boundary);
 *   - ROUTE INVENTORY GUARD (full surface): every (method, route) under
 *     apps/web/src/app/api and app/v1 — except the auth catch-all and the
 *     unauthenticated liveness probe — must appear in COVERED_ALL, so a new
 *     /v1/* or admin route cannot ship without isolation coverage.
 *
 * Fast-skip: CHATY_SKIP_HTTP=1 skips the server-backed blocks (the inventory
 * guard still runs — it needs no server). Tagged describe.sequential: later
 * blocks consume state (tenants, tokens, conversations) created by earlier ones.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  api,
  CookieJar,
  discoverPublicEndpoints,
  discoverRoutes,
  API_DIR,
  startWebServer,
  type WebServer,
} from "./http-helpers.js";
import { adminPool } from "./helpers.js";

const SKIP_HTTP = process.env["CHATY_SKIP_HTTP"] === "1";
const httpDescribe = SKIP_HTTP ? describe.skip : describe.sequential;

// --- per-run actors (unique emails: watch-mode re-runs must not collide) ---
const runNonce = randomUUID().slice(0, 8);
const PASSWORD = "correct-horse-battery";
const jarA = new CookieJar();
const jarB = new CookieJar();
const emailA = `chat-a-${runNonce}@isolation.test`;
const emailB = `chat-b-${runNonce}@isolation.test`;
const TENANT_A_NAME = "Chat Isolation A";
const TENANT_B_NAME = "Chat Isolation B";

/** Seeded balances — bootstrap grants 0, so we top up as chaty_admin. */
const SEED_CREDIT_A = 5;
const SEED_CREDIT_B = 7;

/** A per-tenant business-fact key A and B both write, to prove no collision. */
const FACT_KEY = `custom:chat-matrix-${runNonce}`;
const FACT_A_VALUE = `A-fact-${runNonce}`;
const FACT_B_VALUE = `B-fact-${runNonce}`;

// --- state produced by earlier blocks, consumed by later ones ---
let tenantAId: string | undefined;
let tenantBId: string | undefined;
let publicKeyA: string | undefined;
let publicKeyB: string | undefined;
/** anonToken minted FOR A (visitor 1), a SECOND A visitor, and a B token. */
let anonTokenA: string | undefined;
let anonTokenA2: string | undefined;
let anonTokenB: string | undefined;
/** A's widget conversation (owned by anonTokenA's visitor). */
let widgetConvAId: string | undefined;
/** A's playground conversation. */
let playgroundConvAId: string | undefined;

// --- tiny unknown-body accessors (route responses are untyped JSON) ---
const rec = (v: unknown): Record<string, unknown> =>
  typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
const errorCode = (res: { body: unknown }): unknown => rec(res.body)["error"];
const tenantOf = (res: { body: unknown }): Record<string, unknown> =>
  rec(rec(res.body)["tenant"]);
const factsOf = (res: { body: unknown }): Record<string, unknown>[] => {
  const facts = rec(res.body)["facts"];
  return Array.isArray(facts) ? facts.map(rec) : [];
};
const factValue = (rows: Record<string, unknown>[], key: string): unknown =>
  rows.find((r) => r["key"] === key)?.["value"];

/** A signed anon token is `anonId.exp.sig` — three url-safe segments. */
const looksLikeAnonToken = (t: unknown): boolean =>
  typeof t === "string" && t.split(".").length === 3 && t.split(".").every((p) => p.length > 0);

// --- chaty_admin probes (bypass RLS): seed credits + verify DB state cross-tenant ---
async function seedCredit(tenantId: string, balance: number): Promise<void> {
  await adminPool().query(
    `update tenants set credit_balance = $2 where id = $1`,
    [tenantId, balance],
  );
}
async function dbBalance(tenantId: string): Promise<number> {
  const res = await adminPool().query<{ credit_balance: number }>(
    `select credit_balance from tenants where id = $1`,
    [tenantId],
  );
  return Number(res.rows[0]?.credit_balance ?? -999);
}
async function aiReplyCount(tenantId: string): Promise<number> {
  const res = await adminPool().query<{ n: string }>(
    `select count(*)::int as n from credit_ledger where tenant_id = $1 and reason = 'ai_reply'`,
    [tenantId],
  );
  return Number(res.rows[0]?.n ?? -1);
}
async function conversationRow(
  conversationId: string,
): Promise<{ tenant_id: string; channel: string } | undefined> {
  const res = await adminPool().query<{ tenant_id: string; channel: string }>(
    `select tenant_id, channel from conversations where id = $1`,
    [conversationId],
  );
  return res.rows[0];
}
async function messageStats(
  conversationId: string,
): Promise<{ total: number; foreignTenants: string[] }> {
  const res = await adminPool().query<{ tenant_id: string }>(
    `select tenant_id from messages where conversation_id = $1`,
    [conversationId],
  );
  return {
    total: res.rows.length,
    foreignTenants: [...new Set(res.rows.map((r) => r.tenant_id))],
  };
}

let server: WebServer | undefined;

httpDescribe("agent HTTP matrix (real app on :3100, chaty_test)", () => {
  beforeAll(async () => {
    server = await startWebServer();
  }, 150_000);

  afterAll(async () => {
    await server?.stop();
  }, 30_000);

  // -------------------------------------------------------------------------
  describe("signup + onboarding through the real auth routes", () => {
    it("signs up A and B and provisions their tenants", async () => {
      const signupA = await api(jarA, "POST", "/api/auth/sign-up/email", {
        name: "Chat User A",
        email: emailA,
        password: PASSWORD,
      });
      expect(signupA.status, JSON.stringify(signupA.body)).toBe(200);
      const signupB = await api(jarB, "POST", "/api/auth/sign-up/email", {
        name: "Chat User B",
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

    it("seeds A and B with credits (bootstrap grants 0); GET reflects the live balance", async () => {
      await seedCredit(tenantAId!, SEED_CREDIT_A);
      await seedCredit(tenantBId!, SEED_CREDIT_B);

      const aTenant = await api(jarA, "GET", "/api/admin/tenant");
      expect(tenantOf(aTenant)["creditBalance"]).toBe(SEED_CREDIT_A);
      const bTenant = await api(jarB, "GET", "/api/admin/tenant");
      expect(tenantOf(bTenant)["creditBalance"]).toBe(SEED_CREDIT_B);
    });
  });

  // -------------------------------------------------------------------------
  describe("anon-token minting (POST /v1/anon-token)", () => {
    it("mints two distinct tokens for A and one for B (Turnstile disabled in dev)", async () => {
      const mintA = await api(null, "POST", "/v1/anon-token", { publicKey: publicKeyA });
      expect(mintA.status, JSON.stringify(mintA.body)).toBe(200);
      anonTokenA = rec(mintA.body)["anonToken"] as string;
      expect(looksLikeAnonToken(anonTokenA)).toBe(true);

      const mintA2 = await api(null, "POST", "/v1/anon-token", { publicKey: publicKeyA });
      expect(mintA2.status).toBe(200);
      anonTokenA2 = rec(mintA2.body)["anonToken"] as string;
      expect(looksLikeAnonToken(anonTokenA2)).toBe(true);
      // Fresh mints carry a fresh anonId → two different visitors of tenant A.
      expect(anonTokenA2).not.toBe(anonTokenA);

      const mintB = await api(null, "POST", "/v1/anon-token", { publicKey: publicKeyB });
      expect(mintB.status).toBe(200);
      anonTokenB = rec(mintB.body)["anonToken"] as string;
      expect(looksLikeAnonToken(anonTokenB)).toBe(true);
    });

    it("an unknown public key → 401 unknown_tenant (no token minted)", async () => {
      const res = await api(null, "POST", "/v1/anon-token", {
        publicKey: `pk_live_nope_${runNonce}`,
      });
      expect(res.status, JSON.stringify(res.body)).toBe(401);
      expect(errorCode(res)).toBe("unknown_tenant");
    });
  });

  // -------------------------------------------------------------------------
  describe("widget chat happy path + credit reservation (SPEC §4/§5.3)", () => {
    it("A's publicKey + A's anonToken → 200 served, and A's balance drops by exactly 1", async () => {
      const before = await dbBalance(tenantAId!);
      expect(before).toBe(SEED_CREDIT_A);

      const res = await api(null, "POST", "/v1/chat", {
        publicKey: publicKeyA,
        anonToken: anonTokenA,
        message: "hi",
      });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.headers.get("x-chaty-outcome")).toBe("served");
      widgetConvAId = res.headers.get("x-chaty-conversation-id") ?? undefined;
      expect(widgetConvAId, "served reply must carry the conversation id header").toMatch(
        /^[0-9a-f-]{36}$/,
      );

      // Observable via the admin API AND the raw ledger (belt-and-suspenders).
      const aTenant = await api(jarA, "GET", "/api/admin/tenant");
      expect(tenantOf(aTenant)["creditBalance"]).toBe(SEED_CREDIT_A - 1);
      expect(await dbBalance(tenantAId!)).toBe(SEED_CREDIT_A - 1);
      expect(await aiReplyCount(tenantAId!)).toBe(1);

      // B is untouched by A's spend.
      expect(await dbBalance(tenantBId!)).toBe(SEED_CREDIT_B);
      const bTenant = await api(jarB, "GET", "/api/admin/tenant");
      expect(tenantOf(bTenant)["creditBalance"]).toBe(SEED_CREDIT_B);
    });

    it("the owning visitor may continue their OWN conversation → served, another credit spent", async () => {
      const res = await api(null, "POST", "/v1/chat", {
        publicKey: publicKeyA,
        anonToken: anonTokenA,
        conversationId: widgetConvAId,
        message: "hello",
      });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.headers.get("x-chaty-outcome")).toBe("served");
      // Same conversation threaded, not a new one.
      expect(res.headers.get("x-chaty-conversation-id")).toBe(widgetConvAId);
      expect(await dbBalance(tenantAId!)).toBe(SEED_CREDIT_A - 2);
      expect(await aiReplyCount(tenantAId!)).toBe(2);
    });
  });

  // -------------------------------------------------------------------------
  describe("cross-tenant + within-tenant IDOR on /v1/chat (SPEC §3 item 4)", () => {
    it("a token minted for B is rejected on A's publicKey, and A's token on B's → 401 bad_token", async () => {
      const bTokenOnA = await api(null, "POST", "/v1/chat", {
        publicKey: publicKeyA,
        anonToken: anonTokenB,
        message: "hi",
      });
      expect(bTokenOnA.status, JSON.stringify(bTokenOnA.body)).toBe(401);
      expect(errorCode(bTokenOnA)).toBe("bad_token");

      const aTokenOnB = await api(null, "POST", "/v1/chat", {
        publicKey: publicKeyB,
        anonToken: anonTokenA,
        message: "hi",
      });
      expect(aTokenOnB.status, JSON.stringify(aTokenOnB.body)).toBe(401);
      expect(errorCode(aTokenOnB)).toBe("bad_token");
    });

    it("A's conversationId under B → 403 forbidden_conversation (cross-tenant IDOR)", async () => {
      const res = await api(null, "POST", "/v1/chat", {
        publicKey: publicKeyB,
        anonToken: anonTokenB,
        conversationId: widgetConvAId,
        message: "let me read A's chat",
      });
      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(errorCode(res)).toBe("forbidden_conversation");
    });

    it("A's conversationId under a DIFFERENT visitor of A → 403 (within-tenant IDOR)", async () => {
      const res = await api(null, "POST", "/v1/chat", {
        publicKey: publicKeyA,
        anonToken: anonTokenA2,
        conversationId: widgetConvAId,
        message: "let me read the other visitor's chat",
      });
      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(errorCode(res)).toBe("forbidden_conversation");
    });

    it("none of the rejected probes spent a credit (reservation is post-authorization)", async () => {
      // A still at SEED-2 (two served turns), B still at SEED (never charged).
      expect(await dbBalance(tenantAId!)).toBe(SEED_CREDIT_A - 2);
      expect(await dbBalance(tenantBId!)).toBe(SEED_CREDIT_B);
      expect(await aiReplyCount(tenantBId!)).toBe(0);
    });
  });

  // -------------------------------------------------------------------------
  describe("widget image upload is gated + dormant in the keyless test env (§14.3)", () => {
    it("POST /v1/upload → 503 uploads_not_configured (no bucket → nothing stored, no cross-tenant surface)", async () => {
      // No UPLOADS_S3_* in the test env → the feature is dormant: the gate rejects
      // BEFORE any multipart is buffered or object is stored, so no image can cross
      // tenants because none is ever written. A valid tenant+token still 503s. The
      // tenant-binding auth matrix (unknown key / foreign token → 401), the
      // magic-byte/size/EXIF validation, and the cross-tenant object-key guard are
      // unit-tested against handleUpload/resolveChatAttachments in
      // apps/web/src/lib/uploads/uploads.test.ts.
      const res = await api(null, "POST", "/v1/upload", {
        publicKey: publicKeyA,
        anonToken: anonTokenA,
      });
      expect(res.status, JSON.stringify(res.body)).toBe(503);
      expect(errorCode(res)).toBe("uploads_not_configured");
    });
  });

  // -------------------------------------------------------------------------
  describe("admin playground is session-gated + tenant-scoped (SPEC §14.2)", () => {
    it("POST /api/admin/playground/chat without a session → 401 unauthenticated", async () => {
      const res = await api(null, "POST", "/api/admin/playground/chat", { message: "hi" });
      expect(res.status, JSON.stringify(res.body)).toBe(401);
      expect(errorCode(res)).toBe("unauthenticated");
    });

    it("A runs a playground turn — a 'playground' conversation, and NO credit is moved", async () => {
      const beforeBalance = await dbBalance(tenantAId!);
      const res = await api(jarA, "POST", "/api/admin/playground/chat", { message: "hi" });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      playgroundConvAId = rec(res.body)["conversationId"] as string;
      expect(playgroundConvAId).toMatch(/^[0-9a-f-]{36}$/);
      expect(rec(rec(res.body)["reply"])["text"]).toEqual(expect.any(String));

      // §14.2: the playground never reserves or deducts a credit.
      expect(await dbBalance(tenantAId!)).toBe(beforeBalance);

      // The conversation is A's and lives on the 'playground' channel (never mixed
      // with widget traffic), with exactly the user+assistant pair persisted.
      const convo = await conversationRow(playgroundConvAId);
      expect(convo?.tenant_id).toBe(tenantAId);
      expect(convo?.channel).toBe("playground");
      const stats = await messageStats(playgroundConvAId);
      expect(stats.total).toBe(2);
      expect(stats.foreignTenants).toEqual([tenantAId]);
    });

    it("B cannot thread onto A's playground conversation — gets a FRESH conversation of its own", async () => {
      const res = await api(jarB, "POST", "/api/admin/playground/chat", {
        message: "hi",
        conversationId: playgroundConvAId,
      });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const bConvId = rec(res.body)["conversationId"] as string;
      // B's turn must NOT attach to A's conversation (RLS + channel check).
      expect(bConvId).not.toBe(playgroundConvAId);
      const bConvo = await conversationRow(bConvId);
      expect(bConvo?.tenant_id).toBe(tenantBId);

      // A's playground conversation is untouched: still 2 messages, all A's — B
      // never saw or wrote into it.
      const stats = await messageStats(playgroundConvAId!);
      expect(stats.total).toBe(2);
      expect(stats.foreignTenants).toEqual([tenantAId]);
    });
  });

  // -------------------------------------------------------------------------
  describe("business_facts cross-tenant isolation (SPEC §16.1 — id-less resource)", () => {
    // No id in the URL: every read/write is scoped to the session tenant by
    // construction, so cross-tenant "404" manifests as invisibility — A's fact
    // is indistinguishable from nonexistent to B, and same-key writes never
    // collide (composite PK (tenant_id, key)).
    it("A sets a fact; B never sees it; same-key writes stay independent", async () => {
      const putA = await api(jarA, "PUT", "/api/admin/business-facts", {
        key: FACT_KEY,
        value: FACT_A_VALUE,
      });
      expect(putA.status, JSON.stringify(putA.body)).toBe(200);

      // B's list never contains A's fact.
      const bList = await api(jarB, "GET", "/api/admin/business-facts");
      expect(bList.status).toBe(200);
      expect(factsOf(bList).some((f) => f["key"] === FACT_KEY)).toBe(false);

      // B writes the SAME key — A's row is unaffected, each tenant reads its own.
      const putB = await api(jarB, "PUT", "/api/admin/business-facts", {
        key: FACT_KEY,
        value: FACT_B_VALUE,
      });
      expect(putB.status, JSON.stringify(putB.body)).toBe(200);

      const aFacts = await api(jarA, "GET", "/api/admin/business-facts");
      expect(factValue(factsOf(aFacts), FACT_KEY)).toBe(FACT_A_VALUE);
      const bFacts = await api(jarB, "GET", "/api/admin/business-facts");
      expect(factValue(factsOf(bFacts), FACT_KEY)).toBe(FACT_B_VALUE);
    });

    it("a smuggled tenant_id in the PUT body is rejected (strict schema → 400)", async () => {
      for (const key of ["tenant_id", "tenantId"]) {
        const res = await api(jarB, "PUT", "/api/admin/business-facts", {
          key: FACT_KEY,
          value: FACT_B_VALUE,
          [key]: tenantAId,
        });
        expect(res.status, `${key} must be rejected, got ${JSON.stringify(res.body)}`).toBe(400);
      }
    });
  });
});

// ---------------------------------------------------------------------------
// FULL-API route inventory guard — pure filesystem, runs even under
// CHATY_SKIP_HTTP=1 and even if the server never boots. The admin-only guard
// lives in http.test.ts; THIS one spans the entire surface (api/** + v1/**) so
// a new /v1 widget route (invisible to the admin-only guard) or a new admin
// route cannot ship without landing in a covered set that has real isolation
// coverage above it.
// ---------------------------------------------------------------------------
interface CoveredRoute {
  method: string;
  route: string;
}

/**
 * Every (method, route) with cross-tenant/401 coverage. Admin routes are
 * covered by http.test.ts's matrix (plus this file's playground + business-facts
 * blocks); /v1/* routes are covered by this file's widget blocks. A route on
 * disk that is missing here fails the guard by design.
 */
const COVERED_ALL: CoveredRoute[] = [
  // --- public widget surface (app/v1/**) — covered by this file ---
  { method: "POST", route: "/v1/anon-token" },
  { method: "POST", route: "/v1/chat" },
  { method: "POST", route: "/v1/handoff/contact" },
  // §14.3 customer image upload — anon-token-authed, GATED on UPLOADS_S3_* (503
  // uploads_not_configured when unset, as in the keyless test env). The dormant
  // gate probe is in this file; the tenant-binding auth matrix (unknown key /
  // foreign token → 401) + magic-byte/size/EXIF validation are unit-tested in
  // apps/web/src/lib/uploads/uploads.test.ts, and the cross-tenant object-key
  // guard (a tenant never re-presigns another's key) in resolveChatAttachments.
  { method: "POST", route: "/v1/upload" },
  // GET /v1/widget/config (public, key-authed) + its CORS OPTIONS preflight are
  // covered by http-billing.test.ts (no-secret-leak + unknown-key 401).
  { method: "GET", route: "/v1/widget/config" },
  { method: "OPTIONS", route: "/v1/widget/config" },
  // §11.4 persistent takeover SSE channel — cross-tenant + within-tenant IDOR
  // (foreign/other-visitor → 403 forbidden_conversation, owner → 200 stream)
  // matrix in http-orders.test.ts.
  { method: "GET", route: "/v1/stream" },
  // --- admin surface (app/api/admin/**) — matrix in http.test.ts ---
  { method: "PUT", route: "/api/admin/agent-settings" },
  { method: "POST", route: "/api/admin/bootstrap" },
  { method: "GET", route: "/api/admin/business-facts" },
  { method: "PUT", route: "/api/admin/business-facts" },
  { method: "DELETE", route: "/api/admin/business-facts" },
  // conversations inbox + onboarding (SPEC §15.2) — cross-tenant matrix in http.test.ts.
  { method: "GET", route: "/api/admin/conversations" },
  { method: "GET", route: "/api/admin/conversations/[id]" },
  { method: "GET", route: "/api/admin/conversations/insights" },
  { method: "GET", route: "/api/admin/onboarding" },
  { method: "PATCH", route: "/api/admin/onboarding" },
  { method: "GET", route: "/api/admin/documents" },
  { method: "POST", route: "/api/admin/documents" },
  { method: "DELETE", route: "/api/admin/documents/[id]" },
  { method: "POST", route: "/api/admin/documents/[id]/refresh" },
  { method: "POST", route: "/api/admin/playground/chat" },
  { method: "GET", route: "/api/admin/products" },
  { method: "POST", route: "/api/admin/products" },
  { method: "GET", route: "/api/admin/products/[id]" },
  { method: "PATCH", route: "/api/admin/products/[id]" },
  { method: "DELETE", route: "/api/admin/products/[id]" },
  { method: "POST", route: "/api/admin/products/import-csv" },
  { method: "GET", route: "/api/admin/tenant" },
  { method: "PATCH", route: "/api/admin/tenant" },
  // v1.2 multi-workspace — cross-tenant matrix in http-workspaces.test.ts
  { method: "GET",  route: "/api/admin/workspaces" },
  { method: "POST", route: "/api/admin/workspaces" },
  { method: "POST", route: "/api/admin/workspaces/switch" },
  // billing / usage / handoffs / widget-settings (SPEC §5/§6/§15.2) — 401 sweep
  // in http.test.ts; cross-tenant + mass-assignment matrix in http-billing.test.ts.
  { method: "POST", route: "/api/admin/billing/checkout" },
  { method: "POST", route: "/api/admin/billing/grant" },
  { method: "GET", route: "/api/admin/billing/ledger" },
  { method: "GET", route: "/api/admin/billing/packs" },
  { method: "GET", route: "/api/admin/handoffs" },
  { method: "GET", route: "/api/admin/usage" },
  // §11.4 conversation-analysis rollup — cross-tenant + 401 matrix in http.test.ts.
  { method: "GET", route: "/api/admin/analytics" },
  { method: "GET", route: "/api/admin/widget-settings" },
  { method: "PUT", route: "/api/admin/widget-settings" },
  // integrations / notification routing (SPEC §11.3/§14.4) — matrix in http.test.ts.
  { method: "GET", route: "/api/admin/integrations" },
  { method: "POST", route: "/api/admin/integrations/telegram/link" },
  // telegram group-inbox — 401 sweep + inventory in http.test.ts.
  { method: "GET", route: "/api/admin/integrations/telegram-groups" },
  { method: "POST", route: "/api/admin/integrations/telegram-groups/detect" },
  { method: "POST", route: "/api/admin/integrations/telegram-groups/pool" },
  { method: "GET", route: "/api/admin/integrations/routes" },
  { method: "POST", route: "/api/admin/integrations/routes" },
  { method: "DELETE", route: "/api/admin/integrations/routes/[id]" },
  { method: "POST", route: "/api/admin/integrations/sheets" },
  { method: "DELETE", route: "/api/admin/integrations/sheets" },
  // phase 2: orders (§11.3), tags (§11.4), and the conversation marking +
  // human-takeover sub-routes — cross-tenant + 401 matrix in http-orders.test.ts
  // (plus the 401 sweep in http.test.ts).
  { method: "GET", route: "/api/admin/orders" },
  { method: "GET", route: "/api/admin/orders/[id]" },
  { method: "PATCH", route: "/api/admin/orders/[id]" },
  { method: "GET", route: "/api/admin/orders/connections" },
  { method: "GET", route: "/api/admin/tags" },
  { method: "POST", route: "/api/admin/tags" },
  { method: "DELETE", route: "/api/admin/tags/[tagId]" },
  { method: "POST", route: "/api/admin/conversations/[id]/takeover" },
  { method: "POST", route: "/api/admin/conversations/[id]/handback" },
  { method: "POST", route: "/api/admin/conversations/[id]/reply" },
  { method: "GET", route: "/api/admin/conversations/[id]/tags" },
  { method: "POST", route: "/api/admin/conversations/[id]/tags" },
  { method: "DELETE", route: "/api/admin/conversations/[id]/tags" },
  { method: "PUT", route: "/api/admin/conversations/[id]/tags" },
  // phase 3: customer channels (§11.1) + catalog sync (§11.2) — cross-tenant +
  // §14.6 credential-secret no-leak + sync-ownership matrix in http-channels.test.ts
  // (plus the 401 sweep in http.test.ts). The per-connection channel webhooks
  // (/webhooks/telegram/[connectionId], /webhooks/meta, /webhooks/whatsapp) live
  // outside app/{api,v1}; the webhook inventory guard in http-billing.test.ts owns them.
  { method: "GET", route: "/api/admin/channels" },
  { method: "POST", route: "/api/admin/channels" },
  { method: "DELETE", route: "/api/admin/channels/[id]" },
  // SP1 (2026-07-27): Meta/WhatsApp Embedded Signup connect — requireTenant()+
  // withTenant scoped exactly like the sibling POST above, covered by the same
  // 401 sweep (http.test.ts's own COVERED_ENDPOINTS entry for this route); the
  // DB-backed contract (tenant isolation, per-row status, the maxChannels
  // regression) is unit-tested in meta-connect-route.test.ts.
  { method: "POST", route: "/api/admin/channels/meta/connect" },
  { method: "GET", route: "/api/admin/catalog" },
  { method: "POST", route: "/api/admin/catalog" },
  { method: "DELETE", route: "/api/admin/catalog/[id]" },
  { method: "POST", route: "/api/admin/catalog/[id]/sync" },
  // phase 4: subscription plans + entitlements (§11.5) — the tenant-facing plan
  // status + owner-gated (gateway-agnostic) change; cross-tenant + entitlement
  // + plan-change-authz matrix in http-plans.test.ts (401 sweep in http.test.ts).
  { method: "GET", route: "/api/admin/plan" },
  { method: "POST", route: "/api/admin/plan/change" },
  // --- final-audit punch-list: §14.6 data-subject erasure/export, §15.2 Settings
  // (profile / handoff rules / pause / regenerate widget key), §16.6 FAQ-flywheel
  // review queue. The cross-tenant + owner-scoping + PII-scrub-safety matrix for
  // end-users/profile/handoff lives in http-privacy.test.ts; the 401 sweep for all
  // of them lives in http.test.ts. faq-drafts is dormant (no faq_drafts table yet)
  // → covered by the entry + 401 sweep until the flywheel migration lands. ---
  { method: "GET", route: "/api/admin/profile" },
  { method: "PATCH", route: "/api/admin/profile" },
  { method: "GET", route: "/api/admin/agent-settings/handoff" },
  { method: "PUT", route: "/api/admin/agent-settings/handoff" },
  { method: "POST", route: "/api/admin/agent-settings/pause" },
  { method: "POST", route: "/api/admin/widget-settings/regenerate-key" },
  { method: "GET", route: "/api/admin/faq-drafts" },
  { method: "PATCH", route: "/api/admin/faq-drafts/[id]" },
  { method: "GET", route: "/api/admin/end-users/[id]/export" },
  { method: "DELETE", route: "/api/admin/end-users/[id]" },
  // --- platform owner console (app/api/platform/**) — the SECURITY-CRITICAL
  // god-mode surface. Full 404-for-normal-user sweep + audited/tenant-scoped
  // impersonation matrix live in http-platform.test.ts. ---
  { method: "GET", route: "/api/platform/admins" },
  { method: "POST", route: "/api/platform/admins" },
  { method: "DELETE", route: "/api/platform/admins" },
  { method: "POST", route: "/api/platform/dead-letters/[id]/reenqueue" },
  { method: "POST", route: "/api/platform/impersonation/stop" },
  { method: "POST", route: "/api/platform/kill-switch" },
  { method: "POST", route: "/api/platform/tenants/[id]/impersonate" },
  // §11.5 phase-4 platform plan management (privileged pilot path) — the 404
  // existence-hiding sweep + positive control live in http-platform.test.ts /
  // http-plans.test.ts.
  { method: "POST", route: "/api/platform/plan" },
  { method: "POST", route: "/api/platform/plan/allowance" },
  // v1.3 catalog parity — matrix in http-catalog-parity.test.ts
  { method: "GET", route: "/api/admin/categories" },
  { method: "POST", route: "/api/admin/categories" },
  { method: "PATCH", route: "/api/admin/categories/[id]" },
  { method: "DELETE", route: "/api/admin/categories/[id]" },
  { method: "GET", route: "/api/admin/brands" },
  { method: "POST", route: "/api/admin/brands" },
  { method: "PATCH", route: "/api/admin/brands/[id]" },
  { method: "DELETE", route: "/api/admin/brands/[id]" },
  { method: "GET", route: "/api/admin/product-tags" },
  { method: "POST", route: "/api/admin/product-tags" },
  { method: "DELETE", route: "/api/admin/product-tags/[id]" },
  { method: "GET", route: "/api/admin/promotions" },
  { method: "POST", route: "/api/admin/promotions" },
  { method: "PATCH", route: "/api/admin/promotions/[id]" },
  { method: "DELETE", route: "/api/admin/promotions/[id]" },
  { method: "POST", route: "/api/admin/products/images" },
  { method: "GET", route: "/api/admin/uploads/config" },
  { method: "GET", route: "/api/admin/translations" },
  { method: "PUT", route: "/api/admin/translations" },
  { method: "DELETE", route: "/api/admin/translations" },
  { method: "POST", route: "/api/admin/translate/preview" },
];

describe("full-api route inventory guard (apps/web/src/app/{api,v1})", () => {
  // Routes deliberately outside the isolation matrix:
  //  - /api/auth/[...all] : better-auth catch-all (session issuance itself; the
  //    401/forged-cookie probes in http.test.ts exercise the auth boundary).
  //  - /api/health        : unauthenticated liveness probe, no tenant/DB.
  const isExempt = (r: CoveredRoute): boolean =>
    r.route === "/api/health" || r.route.startsWith("/api/auth/");

  const publicEndpoints = discoverPublicEndpoints();
  const discovered = [...discoverRoutes(API_DIR, "/api"), ...publicEndpoints].filter(
    (e) => !isExempt(e),
  );
  const discoveredKeys = discovered.map((e) => `${e.method} ${e.route}`);
  const coveredKeys = COVERED_ALL.map((e) => `${e.method} ${e.route}`);

  it("finds the widget + admin API on disk (sanity floor)", () => {
    // 6 public /v1 handlers (widget/config GET + OPTIONS, anon-token, chat,
    // handoff/contact, upload POST, and the phase-2 /v1/stream GET) + 72 admin
    // (the final-audit punch-list added profile, agent-settings/handoff + pause,
    // widget-settings/regenerate-key, faq-drafts + [id], and end-users [id] DELETE +
    // export on top of phase-4's plan routes, phase-3's channels/catalog, and the
    // phase-2 orders/tags + conversation marking/takeover sub-routes) + 9 platform
    // handlers — an empty/renamed directory must fail loudly, not vacuously pass the
    // comparison below.
    expect(publicEndpoints.length).toBeGreaterThanOrEqual(4);
    expect(discoveredKeys.length).toBeGreaterThanOrEqual(55);
  });

  it("every route on disk (api/** + v1/**) is covered by an isolation matrix", () => {
    const covered = new Set(coveredKeys);
    const uncovered = discoveredKeys.filter((key) => !covered.has(key));
    expect(
      uncovered,
      `endpoint(s) NOT covered by any HTTP isolation matrix — add cross-tenant + 401 ` +
        `coverage (and a COVERED_ALL entry in http-chat.test.ts, or a COVERED_ENDPOINTS ` +
        `entry in http.test.ts for admin routes) before shipping: ${uncovered.join(", ")}`,
    ).toEqual([]);
  });

  it("no stale covered entries (every covered route still exists on disk)", () => {
    const onDisk = new Set(discoveredKeys);
    const stale = coveredKeys.filter((key) => !onDisk.has(key));
    expect(
      stale,
      `COVERED_ALL entries for routes that no longer exist — remove them: ${stale.join(", ")}`,
    ).toEqual([]);
  });

  it("covered list has no duplicates", () => {
    expect(new Set(coveredKeys).size).toBe(coveredKeys.length);
  });
});
