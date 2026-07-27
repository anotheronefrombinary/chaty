/**
 * HTTP-level cross-tenant matrix — the automated version of the week-1
 * manual curl script (integrator flag #4). Everything here goes through the
 * REAL stack: better-auth signup routes → session cookies → Next route
 * handlers → guard.ts → core services → withTenant/RLS on chaty_test.
 *
 * Boot: beforeAll (not globalSetup) spawns `pnpm --filter @chaty/web dev` on
 * :3100 via http-helpers.ts — scoped to this file so the DB-only suites never
 * pay for a web server; the shared globalSetup (setup.ts) has already
 * migrated/truncated/seeded chaty_test. See http-helpers.ts for the
 * dev-vs-start rationale and the child env contract.
 *
 * The matrix (SPEC §3 item 4 semantics — foreign must be indistinguishable
 * from nonexistent):
 *   - user A + tenant A and user B + tenant B provisioned through the real
 *     auth + bootstrap routes; A creates a product and a text document;
 *   - B's cookie against A's resource ids → 404 on every id route; A's rows
 *     invisible in every collection GET under B's cookie;
 *   - destructive probes verify A's rows SURVIVED, not just the status code;
 *   - PATCH /api/admin/tenant mass-assignment probes (credit_balance,
 *     litellm_key, public_key, agent_paused, settings.model, …) → 400, and
 *     the privileged fields provably unchanged;
 *   - bootstrap double-call → 409;
 *   - every covered endpoint without a cookie → 401 (guard runs before any
 *     body parsing), forged cookie → 401;
 *   - ROUTE INVENTORY GUARD: every (method, route) implemented on disk under
 *     apps/web/src/app/api/admin must appear in COVERED_ENDPOINTS below, and
 *     vice versa — a future admin route cannot ship without matrix coverage.
 *
 * Fast-skip: CHATY_SKIP_HTTP=1 skips the server-backed blocks (the inventory
 * guard still runs — it needs no server). Tagged describe.sequential: later
 * blocks consume state created by earlier ones.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  api,
  CookieJar,
  discoverAdminEndpoints,
  startWebServer,
  type WebServer,
} from "./http-helpers.js";
import { adminPool } from "./helpers.js";

const SKIP_HTTP = process.env["CHATY_SKIP_HTTP"] === "1";
const httpDescribe = SKIP_HTTP ? describe.skip : describe.sequential;

/** Valid-but-nonexistent uuid for 401 probes fired before ids exist. */
const FALLBACK_UUID = "00000000-0000-4000-8000-000000000000";

// --- per-run actors (unique emails: watch-mode re-runs must not collide) ---
const runNonce = randomUUID().slice(0, 8);
const PASSWORD = "correct-horse-battery";
const jarA = new CookieJar();
const jarB = new CookieJar();
const emailA = `http-a-${runNonce}@isolation.test`;
const emailB = `http-b-${runNonce}@isolation.test`;
const TENANT_A_NAME = "HTTP Isolation A";
const PRODUCT_A_NAME = "HTTP Matrix Widget A";
const DOC_A_TITLE = "HTTP matrix doc A";
// business_facts is keyed on (tenant_id, key) with NO id in the URL, so
// isolation is proven by A and B using the SAME key without touching each
// other's row (§16.1 truth boundary; SPEC §3 item 4 semantics).
const FACT_KEY = "custom:matrix";
const FACT_A_VALUE = `A-fact-${runNonce}`;
const FACT_B_VALUE = `B-fact-${runNonce}`;

// --- state produced by the onboarding block, consumed by the matrix ---
let tenantAId: string | undefined;
let tenantBId: string | undefined;
let publicKeyA: string | undefined;
let productAId: string | undefined;
let docAId: string | undefined;
/** A widget conversation seeded for A (the §15.2 inbox matrix target). */
let convAId: string | undefined;

/**
 * THE COVERED LIST — single source of truth for both the 401 sweep and the
 * route inventory guard. Adding an admin route to apps/web makes the guard
 * fail until the route appears here WITH real matrix coverage above it.
 */
interface CoveredEndpoint {
  method: string;
  /** Route pattern exactly as discovered from the filesystem. */
  route: string;
  /** Concrete path for the unauthenticated sweep (ids resolved lazily). */
  probePath: () => string;
}

const COVERED_ENDPOINTS: CoveredEndpoint[] = [
  {
    method: "PUT",
    route: "/api/admin/agent-settings",
    probePath: () => "/api/admin/agent-settings",
  },
  { method: "POST", route: "/api/admin/bootstrap", probePath: () => "/api/admin/bootstrap" },
  {
    method: "GET",
    route: "/api/admin/business-facts",
    probePath: () => "/api/admin/business-facts",
  },
  {
    method: "PUT",
    route: "/api/admin/business-facts",
    probePath: () => "/api/admin/business-facts",
  },
  {
    method: "DELETE",
    route: "/api/admin/business-facts",
    probePath: () => "/api/admin/business-facts?key=custom:matrix",
  },
  // --- conversations inbox (SPEC §15.2) — cross-tenant matrix below ---
  {
    method: "GET",
    route: "/api/admin/conversations",
    probePath: () => "/api/admin/conversations",
  },
  {
    method: "GET",
    route: "/api/admin/conversations/[id]",
    probePath: () => `/api/admin/conversations/${convAId ?? FALLBACK_UUID}`,
  },
  {
    method: "GET",
    route: "/api/admin/conversations/insights",
    probePath: () => "/api/admin/conversations/insights",
  },
  { method: "GET", route: "/api/admin/documents", probePath: () => "/api/admin/documents" },
  { method: "POST", route: "/api/admin/documents", probePath: () => "/api/admin/documents" },
  // --- onboarding write path (SPEC §15.2) — owner-gated, strict slice ---
  {
    method: "GET",
    route: "/api/admin/onboarding",
    probePath: () => "/api/admin/onboarding",
  },
  {
    method: "PATCH",
    route: "/api/admin/onboarding",
    probePath: () => "/api/admin/onboarding",
  },
  {
    method: "DELETE",
    route: "/api/admin/documents/[id]",
    probePath: () => `/api/admin/documents/${docAId ?? FALLBACK_UUID}`,
  },
  {
    method: "POST",
    route: "/api/admin/documents/[id]/refresh",
    probePath: () => `/api/admin/documents/${docAId ?? FALLBACK_UUID}/refresh`,
  },
  {
    method: "POST",
    route: "/api/admin/playground/chat",
    probePath: () => "/api/admin/playground/chat",
  },
  { method: "GET", route: "/api/admin/products", probePath: () => "/api/admin/products" },
  { method: "POST", route: "/api/admin/products", probePath: () => "/api/admin/products" },
  {
    method: "GET",
    route: "/api/admin/products/[id]",
    probePath: () => `/api/admin/products/${productAId ?? FALLBACK_UUID}`,
  },
  {
    method: "PATCH",
    route: "/api/admin/products/[id]",
    probePath: () => `/api/admin/products/${productAId ?? FALLBACK_UUID}`,
  },
  {
    method: "DELETE",
    route: "/api/admin/products/[id]",
    probePath: () => `/api/admin/products/${productAId ?? FALLBACK_UUID}`,
  },
  {
    method: "POST",
    route: "/api/admin/products/import-csv",
    probePath: () => "/api/admin/products/import-csv",
  },
  { method: "GET", route: "/api/admin/tenant", probePath: () => "/api/admin/tenant" },
  { method: "PATCH", route: "/api/admin/tenant", probePath: () => "/api/admin/tenant" },
  // --- billing / usage / widget-settings / handoffs (SPEC §5/§6/§15.2) — no
  // resource id in the URL: always the session tenant (like business-facts/tenant).
  // Cross-tenant coverage lives in http-billing.test.ts ("each cookie sees only
  // its own", widget-settings mass-assignment, ledger/usage isolation), plus the
  // automatic 401 sweep below. ---
  {
    method: "POST",
    route: "/api/admin/billing/checkout",
    probePath: () => "/api/admin/billing/checkout",
  },
  { method: "POST", route: "/api/admin/billing/grant", probePath: () => "/api/admin/billing/grant" },
  {
    method: "GET",
    route: "/api/admin/billing/ledger",
    probePath: () => "/api/admin/billing/ledger",
  },
  {
    method: "GET",
    route: "/api/admin/billing/packs",
    probePath: () => "/api/admin/billing/packs",
  },
  { method: "GET", route: "/api/admin/handoffs", probePath: () => "/api/admin/handoffs" },
  { method: "GET", route: "/api/admin/usage", probePath: () => "/api/admin/usage" },
  // §11.4 conversation-analysis rollup — cross-tenant assertion above; 401 sweep below.
  { method: "GET", route: "/api/admin/analytics", probePath: () => "/api/admin/analytics" },
  {
    method: "GET",
    route: "/api/admin/widget-settings",
    probePath: () => "/api/admin/widget-settings",
  },
  {
    method: "PUT",
    route: "/api/admin/widget-settings",
    probePath: () => "/api/admin/widget-settings",
  },
  // --- integrations / notification routing (SPEC §11.3/§14.4) — every handler
  // is requireTenant()+withTenant scoped; the service-layer tenant-isolation
  // matrix lives in apps/web integrations.test.ts, and the 401 sweep below hits
  // each of these live. No resource id in the URL is the session tenant's own. ---
  { method: "GET", route: "/api/admin/integrations", probePath: () => "/api/admin/integrations" },
  {
    method: "POST",
    route: "/api/admin/integrations/telegram/link",
    probePath: () => "/api/admin/integrations/telegram/link",
  },
  {
    method: "GET",
    route: "/api/admin/integrations/routes",
    probePath: () => "/api/admin/integrations/routes",
  },
  {
    method: "POST",
    route: "/api/admin/integrations/routes",
    probePath: () => "/api/admin/integrations/routes",
  },
  {
    method: "DELETE",
    route: "/api/admin/integrations/routes/[id]",
    probePath: () => `/api/admin/integrations/routes/${FALLBACK_UUID}`,
  },
  {
    method: "POST",
    route: "/api/admin/integrations/sheets",
    probePath: () => "/api/admin/integrations/sheets",
  },
  {
    method: "DELETE",
    route: "/api/admin/integrations/sheets",
    probePath: () => "/api/admin/integrations/sheets",
  },
  // --- phase 2: orders (§11.3), tags (§11.4), and the §11.4 conversation
  // marking + human-takeover sub-routes. Every handler is requireTenant()+
  // withTenant scoped, so the automatic 401 sweep below covers each live; the
  // full cross-tenant matrix (foreign 404 / list scoping / status untouched /
  // takeover-reply-handback lifecycle) lives in http-orders.test.ts. Id routes
  // use the seeded convAId (or FALLBACK before it exists) — the sweep fires
  // unauthenticated, so requireTenant answers 401 before any id is read. ---
  { method: "GET", route: "/api/admin/orders", probePath: () => "/api/admin/orders" },
  {
    method: "GET",
    route: "/api/admin/orders/[id]",
    probePath: () => `/api/admin/orders/${FALLBACK_UUID}`,
  },
  {
    method: "PATCH",
    route: "/api/admin/orders/[id]",
    probePath: () => `/api/admin/orders/${FALLBACK_UUID}`,
  },
  {
    method: "GET",
    route: "/api/admin/orders/connections",
    probePath: () => "/api/admin/orders/connections",
  },
  { method: "GET", route: "/api/admin/tags", probePath: () => "/api/admin/tags" },
  { method: "POST", route: "/api/admin/tags", probePath: () => "/api/admin/tags" },
  {
    method: "DELETE",
    route: "/api/admin/tags/[tagId]",
    probePath: () => `/api/admin/tags/${FALLBACK_UUID}`,
  },
  {
    method: "POST",
    route: "/api/admin/conversations/[id]/takeover",
    probePath: () => `/api/admin/conversations/${convAId ?? FALLBACK_UUID}/takeover`,
  },
  {
    method: "POST",
    route: "/api/admin/conversations/[id]/handback",
    probePath: () => `/api/admin/conversations/${convAId ?? FALLBACK_UUID}/handback`,
  },
  {
    method: "POST",
    route: "/api/admin/conversations/[id]/reply",
    probePath: () => `/api/admin/conversations/${convAId ?? FALLBACK_UUID}/reply`,
  },
  {
    method: "GET",
    route: "/api/admin/conversations/[id]/tags",
    probePath: () => `/api/admin/conversations/${convAId ?? FALLBACK_UUID}/tags`,
  },
  {
    method: "POST",
    route: "/api/admin/conversations/[id]/tags",
    probePath: () => `/api/admin/conversations/${convAId ?? FALLBACK_UUID}/tags`,
  },
  {
    method: "DELETE",
    route: "/api/admin/conversations/[id]/tags",
    probePath: () => `/api/admin/conversations/${convAId ?? FALLBACK_UUID}/tags`,
  },
  {
    method: "PUT",
    route: "/api/admin/conversations/[id]/tags",
    probePath: () => `/api/admin/conversations/${convAId ?? FALLBACK_UUID}/tags`,
  },
  // --- phase 3: customer channels (§11.1) + catalog sync (§11.2). Every handler
  // is requireTenant()+withTenant scoped, so the automatic 401 sweep below covers
  // each live; the full cross-tenant matrix (foreign 404 on disconnect/sync,
  // list-scoping, §14.6 credential-secret no-leak, and the per-connection channel
  // webhooks) lives in http-channels.test.ts. Id routes use FALLBACK_UUID — the
  // sweep fires unauthenticated, so requireTenant answers 401 before any id is read. ---
  { method: "GET", route: "/api/admin/channels", probePath: () => "/api/admin/channels" },
  { method: "POST", route: "/api/admin/channels", probePath: () => "/api/admin/channels" },
  {
    method: "DELETE",
    route: "/api/admin/channels/[id]",
    probePath: () => `/api/admin/channels/${FALLBACK_UUID}`,
  },
  // SP1 (2026-07-27): Meta/WhatsApp Embedded Signup connect — requireTenant()+
  // withTenant scoped exactly like the sibling POST above; covered here by the
  // automatic 401 sweep. persistMetaConnect's own DB-backed contract (tenant
  // isolation, per-row status, the maxChannels regression) is unit-tested in
  // apps/web/src/app/api/admin/channels/meta/connect/meta-connect-route.test.ts.
  {
    method: "POST",
    route: "/api/admin/channels/meta/connect",
    probePath: () => "/api/admin/channels/meta/connect",
  },
  { method: "GET", route: "/api/admin/catalog", probePath: () => "/api/admin/catalog" },
  { method: "POST", route: "/api/admin/catalog", probePath: () => "/api/admin/catalog" },
  {
    method: "DELETE",
    route: "/api/admin/catalog/[id]",
    probePath: () => `/api/admin/catalog/${FALLBACK_UUID}`,
  },
  {
    method: "POST",
    route: "/api/admin/catalog/[id]/sync",
    probePath: () => `/api/admin/catalog/${FALLBACK_UUID}/sync`,
  },
  // --- phase 4: subscription plans / entitlements (SPEC §11.5 / §15.2). Both
  // routes are the SESSION tenant's own (no resource id in the URL) — GET reads
  // the caller's plan, POST /change is owner-gated + gateway-agnostic. The rich
  // cross-tenant matrix (B sees only B's plan, entitlement 402/403 can't be
  // bypassed with a client-sent plan, platform plan-change authz) lives in
  // http-plans.test.ts; here they only need a covered entry + the 401 sweep below. ---
  { method: "GET", route: "/api/admin/plan", probePath: () => "/api/admin/plan" },
  { method: "POST", route: "/api/admin/plan/change", probePath: () => "/api/admin/plan/change" },
  // --- final-audit punch-list: §14.6 data-subject erasure/export, §15.2 Settings
  // (profile / handoff rules / pause / regenerate widget key), §16.6 FAQ-flywheel
  // review queue. Every handler is requireSession/requireTenant-gated, so the
  // automatic 401 sweep below covers each live. The rich cross-tenant + owner-
  // scoping + PII-scrub-safety matrix for end-users/profile/handoff lives in
  // http-privacy.test.ts; faq-drafts is dormant (no faq_drafts table yet → the
  // store returns [] once authed) so the covered entry + 401 sweep is its floor. ---
  { method: "GET", route: "/api/admin/profile", probePath: () => "/api/admin/profile" },
  { method: "PATCH", route: "/api/admin/profile", probePath: () => "/api/admin/profile" },
  {
    method: "GET",
    route: "/api/admin/agent-settings/handoff",
    probePath: () => "/api/admin/agent-settings/handoff",
  },
  {
    method: "PUT",
    route: "/api/admin/agent-settings/handoff",
    probePath: () => "/api/admin/agent-settings/handoff",
  },
  {
    method: "POST",
    route: "/api/admin/agent-settings/pause",
    probePath: () => "/api/admin/agent-settings/pause",
  },
  {
    method: "POST",
    route: "/api/admin/widget-settings/regenerate-key",
    probePath: () => "/api/admin/widget-settings/regenerate-key",
  },
  { method: "GET", route: "/api/admin/faq-drafts", probePath: () => "/api/admin/faq-drafts" },
  {
    method: "PATCH",
    route: "/api/admin/faq-drafts/[id]",
    probePath: () => `/api/admin/faq-drafts/${FALLBACK_UUID}`,
  },
  // §14.6 per-end-user export (GET, any member) + hard-delete erasure (DELETE,
  // owner-only). Id routes use FALLBACK_UUID — the sweep fires unauthenticated,
  // so requireTenant answers 401 before any id is read.
  {
    method: "GET",
    route: "/api/admin/end-users/[id]/export",
    probePath: () => `/api/admin/end-users/${FALLBACK_UUID}/export`,
  },
  {
    method: "DELETE",
    route: "/api/admin/end-users/[id]",
    probePath: () => `/api/admin/end-users/${FALLBACK_UUID}`,
  },
  // --- v1.2 multi-workspace (list/create/switch) — the cross-tenant matrix
  // (foreign switch 404, forged-cookie fallback, list no-leak, stale-tab 409)
  // lives in http-workspaces.test.ts; here they need a covered entry + the
  // automatic 401 sweep below. ---
  { method: "GET",  route: "/api/admin/workspaces",        probePath: () => "/api/admin/workspaces" },
  { method: "POST", route: "/api/admin/workspaces",        probePath: () => "/api/admin/workspaces" },
  { method: "POST", route: "/api/admin/workspaces/switch", probePath: () => "/api/admin/workspaces/switch" },
  // --- telegram group-inbox (pool/detect/list) — session-authed via
  // requireTenant; tenant-scoping is enforced inside the services (all reads/
  // writes under withTenant). Covered here for the inventory guard + the
  // automatic 401 sweep below. ---
  {
    method: "GET",
    route: "/api/admin/integrations/telegram-groups",
    probePath: () => "/api/admin/integrations/telegram-groups",
  },
  {
    method: "POST",
    route: "/api/admin/integrations/telegram-groups/detect",
    probePath: () => "/api/admin/integrations/telegram-groups/detect",
  },
  {
    method: "POST",
    route: "/api/admin/integrations/telegram-groups/pool",
    probePath: () => "/api/admin/integrations/telegram-groups/pool",
  },
  // v1.3 catalog parity — cross-tenant matrix in http-catalog-parity.test.ts
  { method: "GET",    route: "/api/admin/categories",          probePath: () => "/api/admin/categories" },
  { method: "POST",   route: "/api/admin/categories",          probePath: () => "/api/admin/categories" },
  { method: "PATCH",  route: "/api/admin/categories/[id]",     probePath: () => `/api/admin/categories/${FALLBACK_UUID}` },
  { method: "DELETE", route: "/api/admin/categories/[id]",     probePath: () => `/api/admin/categories/${FALLBACK_UUID}` },
  { method: "GET",    route: "/api/admin/brands",              probePath: () => "/api/admin/brands" },
  { method: "POST",   route: "/api/admin/brands",              probePath: () => "/api/admin/brands" },
  { method: "PATCH",  route: "/api/admin/brands/[id]",         probePath: () => `/api/admin/brands/${FALLBACK_UUID}` },
  { method: "DELETE", route: "/api/admin/brands/[id]",         probePath: () => `/api/admin/brands/${FALLBACK_UUID}` },
  { method: "GET",    route: "/api/admin/product-tags",        probePath: () => "/api/admin/product-tags" },
  { method: "POST",   route: "/api/admin/product-tags",        probePath: () => "/api/admin/product-tags" },
  { method: "DELETE", route: "/api/admin/product-tags/[id]",   probePath: () => `/api/admin/product-tags/${FALLBACK_UUID}` },
  { method: "GET",    route: "/api/admin/promotions",          probePath: () => "/api/admin/promotions" },
  { method: "POST",   route: "/api/admin/promotions",          probePath: () => "/api/admin/promotions" },
  { method: "PATCH",  route: "/api/admin/promotions/[id]",     probePath: () => `/api/admin/promotions/${FALLBACK_UUID}` },
  { method: "DELETE", route: "/api/admin/promotions/[id]",     probePath: () => `/api/admin/promotions/${FALLBACK_UUID}` },
  { method: "POST",   route: "/api/admin/products/images",     probePath: () => "/api/admin/products/images" },
  { method: "GET",    route: "/api/admin/uploads/config",      probePath: () => "/api/admin/uploads/config" },
  { method: "GET",    route: "/api/admin/translations",        probePath: () => `/api/admin/translations?entityType=product&entityId=${FALLBACK_UUID}` },
  { method: "PUT",    route: "/api/admin/translations",        probePath: () => "/api/admin/translations" },
  { method: "DELETE", route: "/api/admin/translations",        probePath: () => "/api/admin/translations" },
  { method: "POST",   route: "/api/admin/translate/preview",   probePath: () => "/api/admin/translate/preview" },
];

// --- tiny unknown-body accessors (route responses are untyped JSON) ---
const rec = (v: unknown): Record<string, unknown> =>
  typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
const errorCode = (res: { body: unknown }): unknown => rec(res.body)["error"];
const tenantOf = (res: { body: unknown }): Record<string, unknown> =>
  rec(rec(res.body)["tenant"]);
const itemsOf = (res: { body: unknown }): Record<string, unknown>[] => {
  const items = rec(res.body)["items"];
  return Array.isArray(items) ? items.map(rec) : [];
};
const factsOf = (res: { body: unknown }): Record<string, unknown>[] => {
  const facts = rec(res.body)["facts"];
  return Array.isArray(facts) ? facts.map(rec) : [];
};
const factValue = (
  rows: Record<string, unknown>[],
  key: string,
): unknown => rows.find((r) => r["key"] === key)?.["value"];

/**
 * Seed A a widget conversation directly as chaty_admin (bypassing RLS) — the
 * §15.2 inbox has no HTTP write path in this suite (widget traffic creates
 * conversations in http-chat.test.ts). Two threads:
 *   1. a normal answered thread — the list + transcript target;
 *   2. a knowledge-gap "miss" (the assistant punts) — the insights target.
 * Returns the first conversation id and the normalized "miss" question so the
 * insights assertion can look it up.
 */
async function seedConversationsForA(): Promise<{
  conversationId: string;
  missQuestion: string;
}> {
  if (!tenantAId) throw new Error("seedConversationsForA: tenant A not provisioned yet");
  const pool = adminPool();
  const client = await pool.connect();
  const conversationId = randomUUID();
  const endUserId = randomUUID();
  const missConvId = randomUUID();
  const missEndUserId = randomUUID();
  // Already lowercase + trimmed → equals the insights route's lower(trim(content)).
  const missQuestion = `what is your return policy? (${runNonce})`;
  try {
    await client.query("begin");
    // Thread 1 — answered.
    await client.query(
      `insert into end_users (id, tenant_id, anon_id, name, email)
       values ($1, $2, $3, $4, $5)`,
      [
        endUserId,
        tenantAId,
        `http-conv-a-${runNonce}`,
        "Conv Visitor A",
        `conv-a-${runNonce}@isolation.test`,
      ],
    );
    await client.query(
      `insert into conversations (id, tenant_id, end_user_id, channel, status)
       values ($1, $2, $3, 'widget', 'ai')`,
      [conversationId, tenantAId, endUserId],
    );
    await client.query(
      `insert into messages (id, tenant_id, conversation_id, role, content)
       values ($1, $2, $3, 'user', $4), ($5, $2, $3, 'assistant', $6)`,
      [
        randomUUID(),
        tenantAId,
        conversationId,
        `do you ship to georgia? (${runNonce})`,
        randomUUID(),
        "Yes — we ship nationwide.",
      ],
    );
    // Thread 2 — a "miss" (fallback wording → an unanswered-question insight).
    await client.query(
      `insert into end_users (id, tenant_id, anon_id) values ($1, $2, $3)`,
      [missEndUserId, tenantAId, `http-conv-a-miss-${runNonce}`],
    );
    await client.query(
      `insert into conversations (id, tenant_id, end_user_id, channel, status)
       values ($1, $2, $3, 'widget', 'ai')`,
      [missConvId, tenantAId, missEndUserId],
    );
    await client.query(
      `insert into messages (id, tenant_id, conversation_id, role, content)
       values ($1, $2, $3, 'user', $4), ($5, $2, $3, 'assistant', $6)`,
      [
        randomUUID(),
        tenantAId,
        missConvId,
        missQuestion,
        randomUUID(),
        "I'm not sure about that — let me connect you with the team.",
      ],
    );
    await client.query("commit");
  } catch (err) {
    await client.query("rollback").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  return { conversationId, missQuestion };
}

let server: WebServer | undefined;

httpDescribe("admin API over HTTP (real app on :3100, chaty_test)", () => {
  beforeAll(async () => {
    server = await startWebServer();
  }, 150_000);

  afterAll(async () => {
    await server?.stop();
  }, 30_000);

  describe("signup + onboarding through the real auth routes", () => {
    it("POST /api/auth/sign-up/email signs up A and B and sets session cookies", async () => {
      const resA = await api(jarA, "POST", "/api/auth/sign-up/email", {
        name: "HTTP User A",
        email: emailA,
        password: PASSWORD,
      });
      expect(resA.status, JSON.stringify(resA.body)).toBe(200);
      expect(jarA.size, "signup A must set a session cookie").toBeGreaterThan(0);
      expect(jarA.header()).toContain("session_token");

      const resB = await api(jarB, "POST", "/api/auth/sign-up/email", {
        name: "HTTP User B",
        email: emailB,
        password: PASSWORD,
      });
      expect(resB.status, JSON.stringify(resB.body)).toBe(200);
      expect(jarB.header()).toContain("session_token");
    });

    it("POST /api/admin/bootstrap provisions tenant A and tenant B (201, owner)", async () => {
      const resA = await api(jarA, "POST", "/api/admin/bootstrap", {
        businessName: TENANT_A_NAME,
        currency: "USD",
      });
      expect(resA.status, JSON.stringify(resA.body)).toBe(201);
      expect(rec(resA.body)["role"]).toBe("owner");
      tenantAId = tenantOf(resA)["id"] as string;
      publicKeyA = tenantOf(resA)["publicKey"] as string;
      expect(tenantAId).toMatch(/^[0-9a-f-]{36}$/);
      expect(publicKeyA).toMatch(/^pk_/);

      const resB = await api(jarB, "POST", "/api/admin/bootstrap", {
        businessName: "HTTP Isolation B",
        currency: "GEL",
      });
      expect(resB.status, JSON.stringify(resB.body)).toBe(201);
      tenantBId = tenantOf(resB)["id"] as string;
      expect(tenantBId).toMatch(/^[0-9a-f-]{36}$/);
      expect(tenantBId).not.toBe(tenantAId);
    });

    it("bootstrap double-call → 409 already_provisioned (returns own tenant, unchanged)", async () => {
      const res = await api(jarA, "POST", "/api/admin/bootstrap", {
        businessName: "Second Workspace Attempt",
        currency: "EUR",
      });
      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(errorCode(res)).toBe("already_provisioned");
      expect(tenantOf(res)["id"]).toBe(tenantAId);
    });

    it("a session with no tenant gets 403 no_tenant, never someone else's workspace", async () => {
      const jarC = new CookieJar();
      const resSignup = await api(jarC, "POST", "/api/auth/sign-up/email", {
        name: "HTTP User C",
        email: `http-c-${runNonce}@isolation.test`,
        password: PASSWORD,
      });
      expect(resSignup.status).toBe(200);
      const res = await api(jarC, "GET", "/api/admin/tenant");
      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(errorCode(res)).toBe("no_tenant");
    });

    it("A creates a product and a text document (the matrix targets)", async () => {
      const product = await api(jarA, "POST", "/api/admin/products", {
        name: PRODUCT_A_NAME,
        variants: [{ price: "49.90" }],
      });
      expect(product.status, JSON.stringify(product.body)).toBe(201);
      productAId = rec(product.body)["id"] as string;
      expect(productAId).toMatch(/^[0-9a-f-]{36}$/);

      const doc = await api(jarA, "POST", "/api/admin/documents", {
        type: "text",
        title: DOC_A_TITLE,
        content: `Tenant A secret over HTTP: the vault code is HTTP-A-${runNonce}.`,
      });
      expect(doc.status, JSON.stringify(doc.body)).toBe(201);
      docAId = rec(doc.body)["id"] as string;
      expect(docAId).toMatch(/^[0-9a-f-]{36}$/);
    });

    it("A sets a business fact (the §16.1 matrix target)", async () => {
      const res = await api(jarA, "PUT", "/api/admin/business-facts", {
        key: FACT_KEY,
        value: FACT_A_VALUE,
      });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(rec(rec(res.body)["fact"])["value"]).toBe(FACT_A_VALUE);
    });
  });

  describe("cross-tenant probes: B's cookie against A's resources", () => {
    it("GET /api/admin/products under B is list-scoped empty — A's product invisible", async () => {
      const res = await api(jarB, "GET", "/api/admin/products");
      expect(res.status).toBe(200);
      expect(itemsOf(res), "tenant B must start with an empty catalog").toEqual([]);
      expect(rec(res.body)["total"]).toBe(0);
    });

    it("GET /api/admin/products/:idA under B → 404", async () => {
      const res = await api(jarB, "GET", `/api/admin/products/${productAId}`);
      expect(res.status, JSON.stringify(res.body)).toBe(404);
      expect(errorCode(res)).toBe("not_found");
    });

    it("PATCH and DELETE /api/admin/products/:idA under B → 404, and A's product survives untouched", async () => {
      const patch = await api(jarB, "PATCH", `/api/admin/products/${productAId}`, {
        name: "pwned by B",
      });
      expect(patch.status, JSON.stringify(patch.body)).toBe(404);

      const del = await api(jarB, "DELETE", `/api/admin/products/${productAId}`);
      expect(del.status, JSON.stringify(del.body)).toBe(404);

      // Not just the status code — the row must be provably unharmed.
      const own = await api(jarA, "GET", `/api/admin/products/${productAId}`);
      expect(own.status).toBe(200);
      expect(rec(own.body)["name"]).toBe(PRODUCT_A_NAME);
      expect(rec(own.body)["active"], "B's DELETE must not have deactivated A's product").toBe(true);
    });

    it("POST /api/admin/products cannot smuggle a foreign tenant_id (strict schema → 400)", async () => {
      for (const key of ["tenant_id", "tenantId"]) {
        const res = await api(jarB, "POST", "/api/admin/products", {
          name: `Trojan ${runNonce}`,
          variants: [{ price: "1.00" }],
          [key]: tenantAId,
        });
        expect(res.status, `${key} in body must be rejected, got ${JSON.stringify(res.body)}`).toBe(400);
      }
      const aList = await api(jarA, "GET", "/api/admin/products");
      expect(
        itemsOf(aList).filter((p) => String(p["name"]).startsWith("Trojan")),
        "no trojan product may exist in A's catalog",
      ).toEqual([]);
    });

    it("CSV import lands only in the importer's tenant", async () => {
      const importedName = `Imported Gadget ${runNonce}`;
      const res = await api(jarB, "POST", "/api/admin/products/import-csv", {
        mapping: { name: "Name", price: "Price", sku: "SKU" },
        rows: [
          ["Name", "Price", "SKU"],
          [importedName, "19.90", `IMP-${runNonce}`],
        ],
      });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(rec(res.body)["created"]).toBe(1);
      expect(rec(res.body)["errors"]).toEqual([]);

      const bList = await api(jarB, "GET", "/api/admin/products");
      const bNames = itemsOf(bList).map((p) => p["name"]);
      expect(bNames).toContain(importedName);
      expect(
        itemsOf(bList).filter((p) => p["id"] === productAId),
        "A's product must never appear in B's list",
      ).toEqual([]);

      const aList = await api(jarA, "GET", "/api/admin/products");
      expect(itemsOf(aList).map((p) => p["name"])).not.toContain(importedName);
      expect(rec(aList.body)["total"], "A's catalog must still hold exactly its own product").toBe(1);
    });

    it("GET /api/admin/documents under B is list-scoped empty — A's document invisible", async () => {
      const res = await api(jarB, "GET", "/api/admin/documents");
      expect(res.status).toBe(200);
      expect(itemsOf(res)).toEqual([]);
    });

    it("POST /api/admin/documents/:idA/refresh under B → 404", async () => {
      const res = await api(jarB, "POST", `/api/admin/documents/${docAId}/refresh`);
      expect(res.status, JSON.stringify(res.body)).toBe(404);
    });

    it("DELETE /api/admin/documents/:idA under B → 404, and A's document survives", async () => {
      const res = await api(jarB, "DELETE", `/api/admin/documents/${docAId}`);
      expect(res.status, JSON.stringify(res.body)).toBe(404);

      const own = await api(jarA, "GET", "/api/admin/documents");
      const survivor = itemsOf(own).find((d) => d["id"] === docAId);
      expect(survivor, "A's document must still exist after B's DELETE probe").toBeDefined();
      expect(survivor?.["title"]).toBe(DOC_A_TITLE);
    });

    it("GET /api/admin/tenant returns the caller's own tenant only", async () => {
      const res = await api(jarB, "GET", "/api/admin/tenant");
      expect(res.status).toBe(200);
      expect(tenantOf(res)["id"]).toBe(tenantBId);
      expect(tenantOf(res)["id"]).not.toBe(tenantAId);
      expect(tenantOf(res)["publicKey"]).not.toBe(publicKeyA);
    });

    it("PATCH /api/admin/tenant under B renames only B", async () => {
      const res = await api(jarB, "PATCH", "/api/admin/tenant", {
        name: "HTTP Isolation B Renamed",
      });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(tenantOf(res)["name"]).toBe("HTTP Isolation B Renamed");

      const aTenant = await api(jarA, "GET", "/api/admin/tenant");
      expect(tenantOf(aTenant)["name"], "A's tenant must be untouched by B's PATCH").toBe(TENANT_A_NAME);
    });

    it("GET /api/admin/business-facts under B is tenant-scoped — A's fact invisible", async () => {
      const res = await api(jarB, "GET", "/api/admin/business-facts");
      expect(res.status).toBe(200);
      expect(
        factsOf(res).some((f) => f["key"] === FACT_KEY),
        "A's business fact must never appear under B",
      ).toBe(false);
    });

    it("PUT /api/admin/business-facts under B writes only B; A's same-key fact is unchanged", async () => {
      const put = await api(jarB, "PUT", "/api/admin/business-facts", {
        key: FACT_KEY,
        value: FACT_B_VALUE,
      });
      expect(put.status, JSON.stringify(put.body)).toBe(200);
      expect(rec(rec(put.body)["fact"])["value"]).toBe(FACT_B_VALUE);

      // A's row on the SAME key is untouched — the composite PK is per tenant.
      const aFacts = await api(jarA, "GET", "/api/admin/business-facts");
      expect(factValue(factsOf(aFacts), FACT_KEY)).toBe(FACT_A_VALUE);

      const bFacts = await api(jarB, "GET", "/api/admin/business-facts");
      expect(factValue(factsOf(bFacts), FACT_KEY)).toBe(FACT_B_VALUE);
    });

    it("PUT /api/admin/business-facts cannot smuggle a foreign tenant_id (strict schema → 400)", async () => {
      for (const key of ["tenant_id", "tenantId"]) {
        const res = await api(jarB, "PUT", "/api/admin/business-facts", {
          key: FACT_KEY,
          value: FACT_B_VALUE,
          [key]: tenantAId,
        });
        expect(res.status, `${key} in body must be rejected, got ${JSON.stringify(res.body)}`).toBe(400);
      }
    });

    it("DELETE /api/admin/business-facts under B removes only B's fact; A's survives", async () => {
      const del = await api(jarB, "DELETE", `/api/admin/business-facts?key=${encodeURIComponent(FACT_KEY)}`);
      expect(del.status, JSON.stringify(del.body)).toBe(200);
      expect(rec(del.body)["deleted"]).toBe(true);

      // A's fact is provably intact after B's DELETE probe.
      const aFacts = await api(jarA, "GET", "/api/admin/business-facts");
      expect(factValue(factsOf(aFacts), FACT_KEY)).toBe(FACT_A_VALUE);

      const bFacts = await api(jarB, "GET", "/api/admin/business-facts");
      expect(
        factsOf(bFacts).some((f) => f["key"] === FACT_KEY),
        "B's fact must be gone after its own DELETE",
      ).toBe(false);
    });

    it("GET /api/admin/usage returns each caller's OWN tenant usage (§6, tenant-scoped)", async () => {
      // No id in the URL; RLS scopes every read to the session tenant. Both
      // fresh tenants report their own balance/chart — neither can see the other.
      const a = await api(jarA, "GET", "/api/admin/usage");
      const b = await api(jarB, "GET", "/api/admin/usage");
      expect(a.status, JSON.stringify(a.body)).toBe(200);
      expect(b.status, JSON.stringify(b.body)).toBe(200);
      for (const res of [a, b]) {
        expect(typeof rec(res.body)["balance"]).toBe("number");
        const chart = rec(res.body)["repliesByDay"];
        expect(Array.isArray(chart) && chart.length, "30-day replies chart").toBe(30);
      }
    });

    it("GET /api/admin/analytics returns each caller's OWN analysis rollup (§11.4, tenant-scoped)", async () => {
      // No id in the URL; getAnalysisAnalytics reads only through withTenant, so
      // RLS scopes the rollup to the session tenant. Both fresh tenants report a
      // well-formed (zero-filled) rollup of their own — neither sees the other.
      const a = await api(jarA, "GET", "/api/admin/analytics");
      const b = await api(jarB, "GET", "/api/admin/analytics");
      expect(a.status, JSON.stringify(a.body)).toBe(200);
      expect(b.status, JSON.stringify(b.body)).toBe(200);
      for (const res of [a, b]) {
        const body = rec(res.body);
        expect(typeof body["analyzedConversations"]).toBe("number");
        expect(typeof body["leadsCaptured"]).toBe("number");
        expect(typeof body["unhappyConversations"]).toBe("number");
        expect(Array.isArray(body["intents"]), "intents rollup").toBe(true);
      }
    });

    it("POST /api/admin/billing/checkout is owner + Stripe-key gated (503 when unconfigured)", async () => {
      // B is the owner of B; Stripe is unconfigured in the test env → the
      // key-gated 503 (not a client error). No foreign-tenant surface exists.
      const res = await api(jarB, "POST", "/api/admin/billing/checkout", { packId: "starter" });
      expect(res.status, JSON.stringify(res.body)).toBe(503);
      expect(errorCode(res)).toBe("billing_not_configured");
    });

    it("POST /api/admin/billing/grant is owner + flag gated (403 grants_disabled by default)", async () => {
      const res = await api(jarB, "POST", "/api/admin/billing/grant", { delta: 100 });
      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(errorCode(res)).toBe("grants_disabled");
    });
  });

  describe("conversations inbox cross-tenant (SPEC §15.2)", () => {
    let missQuestion: string | undefined;

    it("seed: A gets a widget conversation + a knowledge-gap 'miss' (direct as chaty_admin)", async () => {
      const seeded = await seedConversationsForA();
      convAId = seeded.conversationId;
      missQuestion = seeded.missQuestion;
      expect(convAId).toMatch(/^[0-9a-f-]{36}$/);
    });

    it("A lists its conversations and reads the full transcript", async () => {
      const list = await api(jarA, "GET", "/api/admin/conversations");
      expect(list.status, JSON.stringify(list.body)).toBe(200);
      expect(itemsOf(list).map((c) => c["id"])).toContain(convAId);

      const detail = await api(jarA, "GET", `/api/admin/conversations/${convAId}`);
      expect(detail.status, JSON.stringify(detail.body)).toBe(200);
      expect(rec(rec(detail.body)["conversation"])["id"]).toBe(convAId);
      const messages = rec(detail.body)["messages"];
      expect(Array.isArray(messages) ? messages.length : 0).toBeGreaterThanOrEqual(2);
    });

    it("GET /api/admin/conversations under B is list-scoped empty — A's threads invisible", async () => {
      const res = await api(jarB, "GET", "/api/admin/conversations");
      expect(res.status).toBe(200);
      expect(itemsOf(res), "tenant B must start with an empty inbox").toEqual([]);
      expect(rec(res.body)["total"]).toBe(0);
    });

    it("GET /api/admin/conversations/:idA under B → 404, and A's thread survives", async () => {
      const res = await api(jarB, "GET", `/api/admin/conversations/${convAId}`);
      expect(res.status, JSON.stringify(res.body)).toBe(404);
      expect(errorCode(res)).toBe("not_found");

      // Foreign == nonexistent, but the row is provably intact for its owner.
      const own = await api(jarA, "GET", `/api/admin/conversations/${convAId}`);
      expect(own.status).toBe(200);
      expect(rec(rec(own.body)["conversation"])["id"]).toBe(convAId);
    });

    it("unknown AND malformed ids answer the same uniform 404 (no existence oracle)", async () => {
      const unknown = await api(jarA, "GET", `/api/admin/conversations/${FALLBACK_UUID}`);
      expect(unknown.status, JSON.stringify(unknown.body)).toBe(404);
      const malformed = await api(jarA, "GET", "/api/admin/conversations/not-a-uuid");
      expect(malformed.status, JSON.stringify(malformed.body)).toBe(404);
    });

    it("insights surfaces A's knowledge gap; B never sees it (tenant-scoped)", async () => {
      const a = await api(jarA, "GET", "/api/admin/conversations/insights");
      expect(a.status, JSON.stringify(a.body)).toBe(200);
      const aQuestions = (
        Array.isArray(rec(a.body)["unanswered"]) ? (rec(a.body)["unanswered"] as unknown[]) : []
      ).map((u) => rec(u)["question"]);
      expect(aQuestions).toContain(missQuestion);

      const b = await api(jarB, "GET", "/api/admin/conversations/insights");
      expect(b.status).toBe(200);
      const bQuestions = (
        Array.isArray(rec(b.body)["unanswered"]) ? (rec(b.body)["unanswered"] as unknown[]) : []
      ).map((u) => rec(u)["question"]);
      expect(bQuestions).not.toContain(missQuestion);
    });
  });

  describe("onboarding write path (SPEC §15.2 — resumable, owner-gated, strict slice)", () => {
    it("A reads its onboarding state and advances the step (progress only moves forward)", async () => {
      const before = await api(jarA, "GET", "/api/admin/onboarding");
      expect(before.status, JSON.stringify(before.body)).toBe(200);
      expect(rec(before.body)["onboarded"]).toBe(false);

      const adv = await api(jarA, "PATCH", "/api/admin/onboarding", { step: 3 });
      expect(adv.status, JSON.stringify(adv.body)).toBe(200);
      expect(rec(rec(adv.body)["onboarding"])["step"]).toBe(3);

      // A resume never rewinds a further-along wizard.
      const rewind = await api(jarA, "PATCH", "/api/admin/onboarding", { step: 1 });
      expect(rewind.status).toBe(200);
      expect(rec(rec(rewind.body)["onboarding"])["step"]).toBe(3);
    });

    it("B's onboarding slice is independent of A's (tenant-scoped settings)", async () => {
      const b = await api(jarB, "GET", "/api/admin/onboarding");
      expect(b.status).toBe(200);
      expect(rec(b.body)["step"]).toBe(0);
      expect(rec(b.body)["onboarded"]).toBe(false);
    });

    it("a privileged/unknown key in the PATCH body is rejected wholesale (§5.4) → 400, nothing applied", async () => {
      const probes: Record<string, unknown>[] = [
        { step: 2, credit_balance: 999_999 },
        { step: 2, onboarded: true },
        { completed: true, litellm_key: "sk-evil" },
        { settings: { model: "gpt-evil" } },
      ];
      for (const body of probes) {
        const res = await api(jarA, "PATCH", "/api/admin/onboarding", body);
        expect(
          res.status,
          `${Object.keys(body).join("+")} must be rejected, got ${JSON.stringify(res.body)}`,
        ).toBe(400);
        expect(errorCode(res)).toBe("invalid_body");
      }
      // The rejected patches applied nothing — A is still un-onboarded at step 3.
      const after = await api(jarA, "GET", "/api/admin/onboarding");
      expect(rec(after.body)["onboarded"]).toBe(false);
      expect(rec(after.body)["step"]).toBe(3);
    });

    it("a session with no tenant cannot touch onboarding → 403 no_tenant", async () => {
      const jarNoTenant = new CookieJar();
      const signup = await api(jarNoTenant, "POST", "/api/auth/sign-up/email", {
        name: "Onboarding No-Tenant",
        email: `http-onb-${runNonce}@isolation.test`,
        password: PASSWORD,
      });
      expect(signup.status).toBe(200);
      const res = await api(jarNoTenant, "PATCH", "/api/admin/onboarding", { step: 1 });
      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(errorCode(res)).toBe("no_tenant");
    });
  });

  describe("tenant PATCH mass-assignment probes (SPEC §5.4 whitelist)", () => {
    // Each probe pairs a legitimate field with one privileged/unknown key:
    // the strict schema must reject the WHOLE request (400), never strip the
    // bad key and apply the rest.
    const probes: Record<string, unknown>[] = [
      { name: "Evil Corp A", credit_balance: 999_999 },
      { name: "Evil Corp A", creditBalance: 999_999 },
      { name: "Evil Corp A", litellm_key: "sk-evil" },
      { name: "Evil Corp A", public_key: "pk_live_evil" },
      { name: "Evil Corp A", publicKey: "pk_live_evil" },
      { name: "Evil Corp A", agent_paused: true },
      { name: "Evil Corp A", agentPaused: true },
      { settings: { currency: "USD", model: "gpt-5-evil" } },
      { settings: { litellm_key: "sk-evil" } },
    ];

    it.each(probes.map((p) => [Object.keys(p).join("+"), p] as const))(
      "PATCH body with %s → 400, nothing applied",
      async (_label, body) => {
        const res = await api(jarA, "PATCH", "/api/admin/tenant", body);
        expect(res.status, JSON.stringify(res.body)).toBe(400);
        expect(errorCode(res)).toBe("invalid_body");
      },
    );

    it("privileged fields are provably unchanged after all probes", async () => {
      const res = await api(jarA, "GET", "/api/admin/tenant");
      expect(res.status).toBe(200);
      const tenant = tenantOf(res);
      expect(tenant["name"], "partial application of a rejected patch").toBe(TENANT_A_NAME);
      expect(tenant["creditBalance"]).toBe(0);
      expect(tenant["publicKey"]).toBe(publicKeyA);
      expect(tenant["agentPaused"]).toBe(false);
      const settings = rec(tenant["settings"]);
      expect(settings["model"]).toBeUndefined();
      expect(settings["litellm_key"]).toBeUndefined();
      expect(settings["currency"]).toBe("USD");
    });
  });

  describe("unauthenticated requests → 401 on every covered endpoint", () => {
    for (const endpoint of COVERED_ENDPOINTS) {
      it(`${endpoint.method} ${endpoint.route} without a cookie → 401`, async () => {
        const res = await api(null, endpoint.method, endpoint.probePath());
        expect(res.status, JSON.stringify(res.body)).toBe(401);
        expect(errorCode(res)).toBe("unauthenticated");
      });
    }

    it("a forged session cookie → 401", async () => {
      const forged = new CookieJar();
      forged.absorb(
        new Response(null, {
          headers: { "set-cookie": "better-auth.session_token=forged-garbage-token" },
        }),
      );
      const res = await api(forged, "GET", "/api/admin/tenant");
      expect(res.status, JSON.stringify(res.body)).toBe(401);
    });
  });
});

// Pure filesystem checks — run even under CHATY_SKIP_HTTP=1 and even if the
// server failed to boot: a route can never be missing from the covered list
// without SOMETHING in CI going red.
describe("route inventory guard (apps/web/src/app/api/admin)", () => {
  const discovered = discoverAdminEndpoints();
  const discoveredKeys = discovered.map((e) => `${e.method} ${e.route}`);
  const coveredKeys = COVERED_ENDPOINTS.map((e) => `${e.method} ${e.route}`);

  it("finds the admin API on disk (sanity floor)", () => {
    // 72 handlers post-final-audit (the punch-list added profile GET/PATCH,
    // agent-settings/handoff GET/PUT, agent-settings/pause POST,
    // widget-settings/regenerate-key POST, faq-drafts GET + [id] PATCH, and
    // end-users [id] DELETE + [id]/export GET on top of the phase-4 set: plan GET +
    // plan/change POST, phase-3 channels/catalog, phase-2 orders/tags + conversation
    // marking/takeover) — an empty/renamed directory must fail loudly, not
    // vacuously pass the coverage comparison below.
    expect(discoveredKeys.length).toBeGreaterThanOrEqual(45);
  });

  it("every admin route handler on disk is covered by this matrix", () => {
    const covered = new Set(coveredKeys);
    const uncovered = discoveredKeys.filter((key) => !covered.has(key));
    expect(
      uncovered,
      `admin endpoint(s) NOT covered by the HTTP isolation matrix — add cross-tenant + 401 coverage ` +
        `(and a COVERED_ENDPOINTS entry) in tests/isolation/http.test.ts before shipping: ${uncovered.join(", ")}`,
    ).toEqual([]);
  });

  it("no stale covered entries (every covered endpoint still exists on disk)", () => {
    const onDisk = new Set(discoveredKeys);
    const stale = coveredKeys.filter((key) => !onDisk.has(key));
    expect(
      stale,
      `COVERED_ENDPOINTS entries for endpoints that no longer exist — remove them: ${stale.join(", ")}`,
    ).toEqual([]);
  });

  it("covered list has no duplicates", () => {
    expect(new Set(coveredKeys).size).toBe(coveredKeys.length);
  });
});
