/**
 * HTTP-level cross-tenant matrix for the PHASE-2 surface (SPEC §11.3 orders /
 * §11.4 inbox marking + takeover + the platform Telegram order bot). Companion of
 * http.test.ts (v1 admin CRUD), http-chat.test.ts (widget/agent), http-billing.test.ts
 * (billing + webhooks), and http-platform.test.ts (owner console); this file owns
 * the phase-2 admin routes, the §11.4 /v1/stream takeover channel, and the
 * /webhooks/telegram/platform callback authorization.
 *
 * Everything goes through the REAL stack booted on :3100 against chaty_test:
 * better-auth signup → session cookies → the new route handlers → guard.ts →
 * @chaty/core / withTenant / RLS. The keyless belt (MODEL_PROVIDER=mock,
 * EMBEDDINGS_PROVIDER=fake) is forced by http-helpers.ts; the Telegram bot stays
 * CREDENTIAL-GATED — TELEGRAM_BOT_TOKEN is UNSET so resolveTelegramApi() is null
 * (every Bot API call is a no-op, no network), while a DUMMY TELEGRAM_WEBHOOK_SECRET
 * (set in extraEnv, verified with pure-local crypto) lets the webhook reach its
 * authorization + DB writes instead of the key-gated 503 — mirroring the dummy
 * Stripe secret in http-billing.test.ts.
 *
 * The rules under test (SPEC §3 item 4 — foreign is indistinguishable from
 * nonexistent — applied to §11.3/§11.4):
 *   - ORDERS: B's cookie can't read/patch A's orders (uniform 404) and A's rows
 *     never appear in B's list; a status PATCH under B leaves A's order untouched;
 *     /orders/connections is scoped to the caller's own notification_routes.
 *   - TAGS: B can't delete A's tag (404, tag survives) and never sees A's palette.
 *   - CONVERSATION MARKING + TAKEOVER: every /conversations/:id/{tags,takeover,
 *     handback,reply} answers 404 for a foreign conversation, and the acting owner
 *     can drive its own thread (proving the 404 is isolation, not a blanket deny).
 *   - /v1/stream: a widget request whose anon token does NOT own the conversation
 *     — cross-tenant OR a different visitor of the same tenant — gets 403
 *     forbidden_conversation; a foreign tenant's token → 401 bad_token; the owning
 *     visitor gets a live SSE 200.
 *   - TELEGRAM callback dual authorization (§11.3): an UNLINKED telegram user, or a
 *     LINKED member of tenant A acting on tenant B's order chat, is rejected and
 *     changes nothing; only a linked member of the ORDER's tenant, from a chat that
 *     tenant registered, may transition it. The member-link nonce is single-use.
 *
 * Fast-skip: CHATY_SKIP_HTTP=1 skips the server-backed blocks. Tagged
 * describe.sequential: later blocks consume state created by earlier ones.
 */
import { randomUUID } from "node:crypto";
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

const SKIP_HTTP = process.env["CHATY_SKIP_HTTP"] === "1";
const httpDescribe = SKIP_HTTP ? describe.skip : describe.sequential;

/** Valid-but-nonexistent uuid for probes fired before/without a real id. */
const FALLBACK_UUID = "00000000-0000-4000-8000-000000000000";

// --- per-run actors (unique emails: watch-mode re-runs must not collide) ---
const runNonce = randomUUID().slice(0, 8);
const PASSWORD = "correct-horse-battery";
const jarA = new CookieJar();
const jarB = new CookieJar();
const emailA = `orders-a-${runNonce}@isolation.test`;
const emailB = `orders-b-${runNonce}@isolation.test`;

/** Dummy webhook secret — PURE-LOCAL verification (no real bot, no network). */
const TELEGRAM_SECRET = `iso-tg-secret-${runNonce}`;

// --- deterministic-ish telegram ids for this run (kept distinct per tenant) ---
const TG_A = 700_000_000 + (parseInt(runNonce.slice(0, 6), 16) % 1_000_000);
const TG_B = TG_A + 1;
const TG_UNLINKED = TG_A + 99;
const TG_LINK = TG_A + 500;
const CHAT_A = 810_000_000 + (parseInt(runNonce.slice(0, 6), 16) % 1_000_000);
const CHAT_B = CHAT_A + 1;

// --- state produced by earlier blocks, consumed by later ones ---
let tenantAId: string | undefined;
let tenantBId: string | undefined;
let ownerAId: string | undefined;
let ownerBId: string | undefined;
let publicKeyA: string | undefined;
let publicKeyB: string | undefined;
/** A seeded order per tenant (there is no admin create-order HTTP route). */
let orderAId: string | undefined;
let orderBId: string | undefined;
/** A seeded widget conversation of A (the §11.4 marking/takeover target). */
let convAId: string | undefined;
/** A widget conversation of A owned by visitor V1 (created via /v1/chat). */
let streamConvAId: string | undefined;
let anonTokenA1: string | undefined;
let anonTokenA2: string | undefined;
let anonTokenB: string | undefined;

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

// --- chaty_admin seeding + inspection (bypass RLS) ------------------------
async function ownerUserId(tenantId: string): Promise<string> {
  const res = await adminPool().query<{ user_id: string }>(
    `select user_id from tenant_members where tenant_id = $1 and role = 'owner' limit 1`,
    [tenantId],
  );
  const id = res.rows[0]?.user_id;
  if (!id) throw new Error(`http-orders: no owner member for tenant ${tenantId}`);
  return id;
}

async function seedCredit(tenantId: string, balance: number): Promise<void> {
  await adminPool().query(`update tenants set credit_balance = $2 where id = $1`, [
    tenantId,
    balance,
  ]);
}

/** Seed an order (status 'new') for a tenant; optionally bound to a conversation. */
async function seedOrder(
  tenantId: string,
  opts: { conversationId?: string } = {},
): Promise<string> {
  const id = randomUUID();
  await adminPool().query(
    `insert into orders (id, tenant_id, conversation_id, status, items, total, currency, customer_name, source)
     values ($1, $2, $3, 'new', $4, '10.00', 'USD', $5, 'agent')`,
    [
      id,
      tenantId,
      opts.conversationId ?? null,
      JSON.stringify([{ variant_id: randomUUID(), name: "Seed line", option_values: {}, qty: 1, unit_price: "10.00" }]),
      `Order customer ${runNonce}`,
    ],
  );
  return id;
}

async function seedConversation(tenantId: string): Promise<string> {
  const convId = randomUUID();
  const euId = randomUUID();
  await adminPool().query(
    `insert into end_users (id, tenant_id, anon_id, name) values ($1, $2, $3, $4)`,
    [euId, tenantId, `orders-eu-${runNonce}-${euId.slice(0, 8)}`, "Marking Visitor"],
  );
  await adminPool().query(
    `insert into conversations (id, tenant_id, end_user_id, channel, status)
     values ($1, $2, $3, 'widget', 'ai')`,
    [convId, tenantId, euId],
  );
  return convId;
}

async function seedTelegramRoute(tenantId: string, chatId: number): Promise<void> {
  await adminPool().query(
    `insert into notification_routes (tenant_id, event, channel, target)
     values ($1, 'new_order', 'telegram', $2)`,
    [tenantId, JSON.stringify({ chat_id: chatId })],
  );
}

async function seedSheetsRoute(tenantId: string): Promise<void> {
  await adminPool().query(
    `insert into notification_routes (tenant_id, event, channel, target)
     values ($1, 'new_order', 'sheets', $2)`,
    [tenantId, JSON.stringify({ spreadsheet_id: `sheet-${runNonce}` })],
  );
}

async function setMemberTelegram(
  tenantId: string,
  userId: string,
  telegramId: number,
): Promise<void> {
  await adminPool().query(
    `update tenant_members set telegram_user_id = $3 where tenant_id = $1 and user_id = $2`,
    [tenantId, userId, String(telegramId)],
  );
}

async function orderStatus(orderId: string): Promise<string | undefined> {
  const res = await adminPool().query<{ status: string }>(
    `select status from orders where id = $1`,
    [orderId],
  );
  return res.rows[0]?.status;
}

async function conversationStatusOf(conversationId: string): Promise<string | undefined> {
  const res = await adminPool().query<{ status: string }>(
    `select status from conversations where id = $1`,
    [conversationId],
  );
  return res.rows[0]?.status;
}

// --- telegram webhook driver (raw POST; no api() — the secret is a header) ---
let updateSeq = Date.now();
const nextUpdateId = (): number => (updateSeq += 1);

async function postTelegram(
  update: Record<string, unknown>,
  secret: string = TELEGRAM_SECRET,
): Promise<ApiResponse> {
  const res = await fetch(`${BASE_URL}/webhooks/telegram/platform`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-telegram-bot-api-secret-token": secret,
    },
    body: JSON.stringify(update),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  let body: unknown;
  if (text !== "") {
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
  }
  return { status: res.status, body, headers: res.headers };
}

function orderCallbackUpdate(from: number, chat: number, orderId: string): Record<string, unknown> {
  return {
    update_id: nextUpdateId(),
    callback_query: {
      id: `cbq-${randomUUID().slice(0, 8)}`,
      from: { id: from },
      message: { message_id: nextUpdateId(), chat: { id: chat, type: "group" } },
      data: `cf:${orderId}`, // cf = confirm (new → confirmed)
    },
  };
}

function startUpdate(from: number, chat: number, nonce: string): Record<string, unknown> {
  return {
    update_id: nextUpdateId(),
    message: {
      message_id: nextUpdateId(),
      chat: { id: chat, type: "private" },
      from: { id: from },
      text: `/start ${nonce}`,
    },
  };
}

// --- /v1/stream opener (SSE 200 can't be read via api()'s full-body drain) ---
async function openStream(
  query: string,
): Promise<{ status: number; contentType: string | null; firstChunk: string }> {
  const controller = new AbortController();
  const res = await fetch(`${BASE_URL}/v1/stream?${query}`, {
    signal: controller.signal,
  });
  let firstChunk = "";
  try {
    if (res.body) {
      const reader = res.body.getReader();
      try {
        const { value } = await reader.read();
        if (value) firstChunk = new TextDecoder().decode(value);
      } finally {
        await reader.cancel().catch(() => {});
      }
    }
  } catch {
    /* aborted before a chunk arrived — status/headers are already captured */
  } finally {
    controller.abort();
  }
  return { status: res.status, contentType: res.headers.get("content-type"), firstChunk };
}

let server: WebServer | undefined;

httpDescribe("phase-2 HTTP matrix (orders/tags/inbox/stream/telegram, chaty_test)", () => {
  beforeAll(async () => {
    server = await startWebServer({ TELEGRAM_WEBHOOK_SECRET: TELEGRAM_SECRET });
  }, 150_000);

  afterAll(async () => {
    await server?.stop();
  }, 30_000);

  // -------------------------------------------------------------------------
  describe("signup + bootstrap two tenants", () => {
    it("signs up A and B and provisions their tenants", async () => {
      const signupA = await api(jarA, "POST", "/api/auth/sign-up/email", {
        name: "Orders User A",
        email: emailA,
        password: PASSWORD,
      });
      expect(signupA.status, JSON.stringify(signupA.body)).toBe(200);
      const signupB = await api(jarB, "POST", "/api/auth/sign-up/email", {
        name: "Orders User B",
        email: emailB,
        password: PASSWORD,
      });
      expect(signupB.status, JSON.stringify(signupB.body)).toBe(200);

      const bootA = await api(jarA, "POST", "/api/admin/bootstrap", {
        businessName: "Orders Isolation A",
        currency: "USD",
      });
      expect(bootA.status, JSON.stringify(bootA.body)).toBe(201);
      tenantAId = tenantOf(bootA)["id"] as string;
      publicKeyA = tenantOf(bootA)["publicKey"] as string;

      const bootB = await api(jarB, "POST", "/api/admin/bootstrap", {
        businessName: "Orders Isolation B",
        currency: "USD",
      });
      expect(bootB.status, JSON.stringify(bootB.body)).toBe(201);
      tenantBId = tenantOf(bootB)["id"] as string;
      publicKeyB = tenantOf(bootB)["publicKey"] as string;

      expect(tenantAId).toMatch(/^[0-9a-f-]{36}$/);
      expect(tenantBId).not.toBe(tenantAId);

      ownerAId = await ownerUserId(tenantAId!);
      ownerBId = await ownerUserId(tenantBId!);
      // Credits so A's widget /v1/chat (stream block) can reserve a reply.
      await seedCredit(tenantAId!, 20);
    });
  });

  // -------------------------------------------------------------------------
  describe("orders cross-tenant (SPEC §11.3 / §15.2)", () => {
    it("seed: one order per tenant (direct as chaty_admin — no admin create route)", async () => {
      orderAId = await seedOrder(tenantAId!);
      orderBId = await seedOrder(tenantBId!);
      // A gets a Google-Sheets connection so the /connections banner is testable.
      await seedSheetsRoute(tenantAId!);
      expect(orderAId).toMatch(/^[0-9a-f-]{36}$/);
    });

    it("GET /api/admin/orders is tenant-scoped — each sees only its own order", async () => {
      const a = await api(jarA, "GET", "/api/admin/orders");
      expect(a.status, JSON.stringify(a.body)).toBe(200);
      const aIds = itemsOf(a).map((o) => o["id"]);
      expect(aIds).toContain(orderAId);
      expect(aIds, "A must never see B's order").not.toContain(orderBId);

      const b = await api(jarB, "GET", "/api/admin/orders");
      expect(b.status).toBe(200);
      const bIds = itemsOf(b).map((o) => o["id"]);
      expect(bIds).toContain(orderBId);
      expect(bIds, "B must never see A's order").not.toContain(orderAId);
    });

    it("GET /api/admin/orders/:idA under B → 404, and A can read its own", async () => {
      const foreign = await api(jarB, "GET", `/api/admin/orders/${orderAId}`);
      expect(foreign.status, JSON.stringify(foreign.body)).toBe(404);
      expect(errorCode(foreign)).toBe("not_found");

      const own = await api(jarA, "GET", `/api/admin/orders/${orderAId}`);
      expect(own.status).toBe(200);
      expect(rec(own.body)["id"]).toBe(orderAId);
      expect(rec(own.body)["status"]).toBe("new");
    });

    it("unknown AND malformed order ids answer the same uniform 404 (no existence oracle)", async () => {
      const unknown = await api(jarA, "GET", `/api/admin/orders/${FALLBACK_UUID}`);
      expect(unknown.status).toBe(404);
      const malformed = await api(jarA, "GET", "/api/admin/orders/not-a-uuid");
      expect(malformed.status).toBe(404);
    });

    it("PATCH /api/admin/orders/:idA under B → 404, and A's order status is untouched", async () => {
      const patch = await api(jarB, "PATCH", `/api/admin/orders/${orderAId}`, {
        status: "confirmed",
      });
      expect(patch.status, JSON.stringify(patch.body)).toBe(404);
      expect(await orderStatus(orderAId!), "B's PATCH must not move A's order").toBe("new");
    });

    it("A can PATCH its OWN order (proves the 404 above is isolation, not a blanket deny)", async () => {
      const patch = await api(jarA, "PATCH", `/api/admin/orders/${orderAId}`, {
        status: "confirmed",
      });
      expect(patch.status, JSON.stringify(patch.body)).toBe(200);
      expect(rec(patch.body)["status"]).toBe("confirmed");
      expect(await orderStatus(orderAId!)).toBe("confirmed");
    });

    it("GET /api/admin/orders/connections reflects only the caller's own routes", async () => {
      const a = await api(jarA, "GET", "/api/admin/orders/connections");
      expect(a.status, JSON.stringify(a.body)).toBe(200);
      expect(rec(rec(a.body)["sheets"])["linked"], "A wired a sheet").toBe(true);

      const b = await api(jarB, "GET", "/api/admin/orders/connections");
      expect(b.status).toBe(200);
      expect(rec(rec(b.body)["sheets"])["linked"], "A's sheet must not leak to B").toBe(false);
      expect(rec(rec(b.body)["telegram"])["linked"]).toBe(false);
    });
  });

  // -------------------------------------------------------------------------
  describe("tags cross-tenant (SPEC §11.4 marking)", () => {
    let tagAId: string | undefined;

    it("A creates a custom tag; B never sees it in its own palette", async () => {
      const create = await api(jarA, "POST", "/api/admin/tags", {
        name: `A-secret-tag-${runNonce}`,
        color: "#123abc",
      });
      expect(create.status, JSON.stringify(create.body)).toBe(201);
      tagAId = rec(create.body)["id"] as string;
      expect(tagAId).toMatch(/^[0-9a-f-]{36}$/);

      const bList = await api(jarB, "GET", "/api/admin/tags");
      expect(bList.status).toBe(200);
      const bNames = itemsOf(bList).map((t) => t["name"]);
      expect(bNames, "A's custom tag must never appear in B's palette").not.toContain(
        `A-secret-tag-${runNonce}`,
      );
      expect(itemsOf(bList).map((t) => t["id"])).not.toContain(tagAId);
    });

    it("DELETE /api/admin/tags/:tagIdA under B → 404, and A's tag survives", async () => {
      const del = await api(jarB, "DELETE", `/api/admin/tags/${tagAId}`);
      expect(del.status, JSON.stringify(del.body)).toBe(404);
      expect(errorCode(del)).toBe("not_found");

      const aList = await api(jarA, "GET", "/api/admin/tags");
      expect(
        itemsOf(aList).map((t) => t["id"]),
        "B's DELETE must not have removed A's tag",
      ).toContain(tagAId);
    });

    it("A can delete its OWN tag (proves the 404 is isolation)", async () => {
      const del = await api(jarA, "DELETE", `/api/admin/tags/${tagAId}`);
      expect(del.status, JSON.stringify(del.body)).toBe(200);
      expect(rec(del.body)["ok"]).toBe(true);
    });
  });

  // -------------------------------------------------------------------------
  describe("conversation marking + takeover cross-tenant (SPEC §11.4)", () => {
    it("seed: A gets a widget conversation (direct as chaty_admin)", async () => {
      convAId = await seedConversation(tenantAId!);
      expect(convAId).toMatch(/^[0-9a-f-]{36}$/);
    });

    it("GET /conversations/:idA/tags sidebar is A-only — B → 404", async () => {
      const own = await api(jarA, "GET", `/api/admin/conversations/${convAId}/tags`);
      expect(own.status, JSON.stringify(own.body)).toBe(200);
      expect(rec(own.body)["hasCustomer"]).toBe(true);

      const foreign = await api(jarB, "GET", `/api/admin/conversations/${convAId}/tags`);
      expect(foreign.status, JSON.stringify(foreign.body)).toBe(404);
      expect(errorCode(foreign)).toBe("not_found");
    });

    it("POST/DELETE/PUT /conversations/:idA/tags under B all answer 404 (foreign thread)", async () => {
      const assign = await api(jarB, "POST", `/api/admin/conversations/${convAId}/tags`, {
        target: "conversation",
        tagId: FALLBACK_UUID,
      });
      expect(assign.status, JSON.stringify(assign.body)).toBe(404);

      const unassign = await api(
        jarB,
        "DELETE",
        `/api/admin/conversations/${convAId}/tags?target=conversation&tagId=${FALLBACK_UUID}`,
      );
      expect(unassign.status).toBe(404);

      const notes = await api(jarB, "PUT", `/api/admin/conversations/${convAId}/tags`, {
        notes: "B trying to write A's customer notes",
      });
      expect(notes.status).toBe(404);
    });

    it("A can tag its OWN conversation (proves the 404s are isolation)", async () => {
      const tag = await api(jarA, "POST", "/api/admin/tags", {
        name: `conv-tag-${runNonce}`,
      });
      expect(tag.status).toBe(201);
      const assign = await api(jarA, "POST", `/api/admin/conversations/${convAId}/tags`, {
        target: "conversation",
        tagId: rec(tag.body)["id"],
      });
      expect(assign.status, JSON.stringify(assign.body)).toBe(201);
    });

    it("takeover / handback / reply on A's conversation reject B and leave it untouched", async () => {
      // B's cross-tenant probes — every one a uniform 404, and A's conversation
      // stays in its original 'ai' state.
      const takeoverB = await api(jarB, "POST", `/api/admin/conversations/${convAId}/takeover`);
      expect(takeoverB.status, JSON.stringify(takeoverB.body)).toBe(404);
      const handbackB = await api(jarB, "POST", `/api/admin/conversations/${convAId}/handback`);
      expect(handbackB.status).toBe(404);
      const replyB = await api(jarB, "POST", `/api/admin/conversations/${convAId}/reply`, {
        message: "B injecting into A's thread",
      });
      expect(replyB.status).toBe(404);
      expect(await conversationStatusOf(convAId!), "B's probes must not move A's status").toBe("ai");
    });

    it("A drives its OWN takeover → reply → handback lifecycle (0-credit human reply)", async () => {
      const takeover = await api(jarA, "POST", `/api/admin/conversations/${convAId}/takeover`);
      expect(takeover.status, JSON.stringify(takeover.body)).toBe(200);
      expect(rec(takeover.body)["status"]).toBe("human");

      const reply = await api(jarA, "POST", `/api/admin/conversations/${convAId}/reply`, {
        message: "A human agent here — how can I help?",
      });
      expect(reply.status, JSON.stringify(reply.body)).toBe(200);
      expect(typeof rec(reply.body)["seq"]).toBe("number");

      const handback = await api(jarA, "POST", `/api/admin/conversations/${convAId}/handback`);
      expect(handback.status).toBe(200);
      expect(rec(handback.body)["status"]).toBe("ai");
    });
  });

  // -------------------------------------------------------------------------
  describe("/v1/stream takeover channel authorization (SPEC §11.4)", () => {
    it("seed: A's widget conversation owned by visitor V1 (via the real /v1/chat)", async () => {
      const mint1 = await api(null, "POST", "/v1/anon-token", { publicKey: publicKeyA });
      expect(mint1.status, JSON.stringify(mint1.body)).toBe(200);
      anonTokenA1 = rec(mint1.body)["anonToken"] as string;
      const mint2 = await api(null, "POST", "/v1/anon-token", { publicKey: publicKeyA });
      anonTokenA2 = rec(mint2.body)["anonToken"] as string;
      const mintB = await api(null, "POST", "/v1/anon-token", { publicKey: publicKeyB });
      anonTokenB = rec(mintB.body)["anonToken"] as string;

      const chat = await api(null, "POST", "/v1/chat", {
        publicKey: publicKeyA,
        anonToken: anonTokenA1,
        message: "hi",
      });
      expect(chat.status, JSON.stringify(chat.body)).toBe(200);
      streamConvAId = chat.headers.get("x-chaty-conversation-id") ?? undefined;
      expect(streamConvAId).toMatch(/^[0-9a-f-]{36}$/);
    });

    it("the owning visitor gets a live SSE 200 stream", async () => {
      const q =
        `conversation=${streamConvAId}` +
        `&key=${encodeURIComponent(publicKeyA!)}` +
        `&token=${encodeURIComponent(anonTokenA1!)}&from=latest`;
      const s = await openStream(q);
      expect(s.status, "the owner must be able to open the stream").toBe(200);
      expect(s.contentType ?? "").toContain("text/event-stream");
    });

    it("a DIFFERENT visitor of the SAME tenant → 403 forbidden_conversation (within-tenant IDOR)", async () => {
      const res = await api(
        null,
        "GET",
        `/v1/stream?conversation=${streamConvAId}` +
          `&key=${encodeURIComponent(publicKeyA!)}&token=${encodeURIComponent(anonTokenA2!)}`,
      );
      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(errorCode(res)).toBe("forbidden_conversation");
    });

    it("a foreign tenant's token+key on A's conversation → 403 forbidden_conversation (cross-tenant IDOR)", async () => {
      const res = await api(
        null,
        "GET",
        `/v1/stream?conversation=${streamConvAId}` +
          `&key=${encodeURIComponent(publicKeyB!)}&token=${encodeURIComponent(anonTokenB!)}`,
      );
      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(errorCode(res)).toBe("forbidden_conversation");
    });

    it("a B token presented on A's public key → 401 bad_token (HMAC binds one tenant)", async () => {
      const res = await api(
        null,
        "GET",
        `/v1/stream?conversation=${streamConvAId}` +
          `&key=${encodeURIComponent(publicKeyA!)}&token=${encodeURIComponent(anonTokenB!)}`,
      );
      expect(res.status, JSON.stringify(res.body)).toBe(401);
      expect(errorCode(res)).toBe("bad_token");
    });

    it("a malformed conversation id → 400 (fail-closed before any tenant work)", async () => {
      const res = await api(
        null,
        "GET",
        `/v1/stream?conversation=not-a-uuid&key=${encodeURIComponent(publicKeyA!)}&token=${encodeURIComponent(anonTokenA1!)}`,
      );
      expect(res.status).toBe(400);
    });
  });

  // -------------------------------------------------------------------------
  describe("telegram order-bot callback dual authorization (SPEC §11.3)", () => {
    it("seed: linked members + registered group chats + one order per tenant", async () => {
      await setMemberTelegram(tenantAId!, ownerAId!, TG_A);
      await setMemberTelegram(tenantBId!, ownerBId!, TG_B);
      await seedTelegramRoute(tenantAId!, CHAT_A);
      await seedTelegramRoute(tenantBId!, CHAT_B);
      orderAId = await seedOrder(tenantAId!); // fresh 'new' order for A
      orderBId = await seedOrder(tenantBId!); // fresh 'new' order for B
    });

    it("a wrong/absent secret_token is rejected before any dispatch (401)", async () => {
      const res = await postTelegram(
        orderCallbackUpdate(TG_A, CHAT_A, orderAId!),
        "totally-wrong-secret",
      );
      expect(res.status, JSON.stringify(res.body)).toBe(401);
      expect(errorCode(res)).toBe("invalid_secret");
      expect(await orderStatus(orderAId!)).toBe("new");
    });

    it("an UNLINKED telegram user on A's order/chat is rejected (not_linked), order unchanged", async () => {
      const res = await postTelegram(orderCallbackUpdate(TG_UNLINKED, CHAT_A, orderAId!));
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(rec(res.body)["authorized"]).toBe(false);
      expect(rec(res.body)["reason"]).toBe("not_linked");
      expect(await orderStatus(orderAId!)).toBe("new");
    });

    it("A's linked member acting on B's order+chat is rejected (not_linked), B's order unchanged", async () => {
      // TG_A is a linked member of tenant A only. The order + button chat belong to
      // B; under B's RLS context the member lookup finds nothing → not_linked, even
      // though the button chat IS one B registered. Cross-tenant action denied.
      const res = await postTelegram(orderCallbackUpdate(TG_A, CHAT_B, orderBId!));
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(rec(res.body)["authorized"]).toBe(false);
      expect(rec(res.body)["reason"]).toBe("not_linked");
      expect(await orderStatus(orderBId!), "A's staff must not move B's order").toBe("new");
    });

    it("B's own linked member from the WRONG chat is rejected (chat_mismatch)", async () => {
      // Right tenant + right user, but the button chat is A's group — condition (a)
      // of the dual check fails. A fresh B order stays 'new'.
      const orderB2 = await seedOrder(tenantBId!);
      const res = await postTelegram(orderCallbackUpdate(TG_B, CHAT_A, orderB2));
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(rec(res.body)["authorized"]).toBe(false);
      expect(rec(res.body)["reason"]).toBe("chat_mismatch");
      expect(await orderStatus(orderB2)).toBe("new");
    });

    it("B's linked member from B's registered chat IS authorized → B's order confirmed", async () => {
      const res = await postTelegram(orderCallbackUpdate(TG_B, CHAT_B, orderBId!));
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(rec(res.body)["authorized"], JSON.stringify(res.body)).toBe(true);
      expect(rec(res.body)["status"]).toBe("confirmed");
      expect(await orderStatus(orderBId!)).toBe("confirmed");
    });

    it("a callback for an unknown order id resolves to no tenant (order_not_found)", async () => {
      const res = await postTelegram(orderCallbackUpdate(TG_B, CHAT_B, FALLBACK_UUID));
      expect(res.status).toBe(200);
      expect(rec(res.body)["action"]).toBe("order_not_found");
    });
  });

  // -------------------------------------------------------------------------
  describe("telegram member-link nonce is single-use (SPEC §11.3)", () => {
    const linkUserId = `iso-link-user-${runNonce}`;
    const nonceVal = `iso-link-nonce-${runNonce}`;

    it("seed: a fresh member of A + a one-time link nonce (direct as chaty_admin)", async () => {
      await adminPool().query(
        `insert into "user" (id, name, email, email_verified) values ($1, $2, $3, true)`,
        [linkUserId, "Link User", `link-${runNonce}@isolation.test`],
      );
      await adminPool().query(
        `insert into tenant_members (tenant_id, user_id, role) values ($1, $2, 'member')`,
        [tenantAId, linkUserId],
      );
      await adminPool().query(
        `insert into telegram_link_nonces (nonce, tenant_id, tenant_member_user_id, expires_at)
         values ($1, $2, $3, now() + interval '1 hour')`,
        [nonceVal, tenantAId, linkUserId],
      );
    });

    it("the first /start <nonce> links the member's telegram account", async () => {
      const res = await postTelegram(startUpdate(TG_LINK, TG_LINK, nonceVal));
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(rec(res.body)["linked"]).toBe(true);
      expect(rec(res.body)["tenantId"]).toBe(tenantAId);

      const linked = await adminPool().query<{ telegram_user_id: string | null; consumed_at: unknown }>(
        `select m.telegram_user_id, n.consumed_at
           from tenant_members m
           join telegram_link_nonces n on n.tenant_member_user_id = m.user_id and n.tenant_id = m.tenant_id
          where m.tenant_id = $1 and m.user_id = $2`,
        [tenantAId, linkUserId],
      );
      expect(linked.rows[0]?.telegram_user_id).toBe(String(TG_LINK));
      expect(linked.rows[0]?.consumed_at, "the nonce is now consumed").not.toBeNull();
    });

    it("a REPLAY of the same nonce (fresh update_id) does NOT link again — single-use holds", async () => {
      const res = await postTelegram(startUpdate(TG_LINK, TG_LINK, nonceVal));
      expect(res.status).toBe(200);
      expect(rec(res.body)["linked"], "a consumed nonce must never re-link").toBe(false);
      expect(["already_used", "invalid_nonce"]).toContain(rec(res.body)["reason"]);
    });
  });
});
