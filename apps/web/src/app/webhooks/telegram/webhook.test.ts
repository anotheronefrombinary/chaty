/**
 * Platform Telegram webhook tests (SPEC §11.3 / §14.4) against a live DB with
 * throwaway tenants (same posture as the orders/platform tests). Proves the
 * security contract the ONE-bot design rides on:
 *  - secret_token verification (unset → 503, wrong → 401, right → processed);
 *  - /start nonce is single-use (a replay does not rebind);
 *  - callback authorization requires BOTH (a) the button chat == the order
 *    tenant's stored chat AND (b) a linked member with a permitted role — an
 *    unlinked user and a cross-tenant chat are both rejected with no state change;
 *  - update_id idempotency (a retried delivery is a no-op).
 *
 * The Bot API client is a FAKE (no live token), so nothing hits the network.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  getAppDb,
  notificationRoutes,
  orders,
  telegramLinkNonces,
  tenantMembers,
  tenants,
  user as userTable,
  withTenant,
} from "@chaty/db";
import { drizzleOperators } from "@chaty/core";
import type {
  AnswerCallbackParams,
  SendMessageParams,
  TelegramApi,
  TelegramUpdate,
} from "@chaty/core";
import { handleTelegramWebhook } from "./_lib";

const SECRET = "test-webhook-secret";
const createdUserIds: string[] = [];
const createdTenantIds: string[] = [];
const insertedUpdateIds: string[] = [];

function fakeTelegram() {
  const sent: SendMessageParams[] = [];
  const answered: AnswerCallbackParams[] = [];
  const api: TelegramApi = {
    async sendMessage(p) {
      sent.push(p);
      return { ok: true, messageId: 1 };
    },
    async answerCallbackQuery(p) {
      answered.push(p);
      return { ok: true };
    },
    async editMessageReplyMarkup() {
      return { ok: true };
    },
  };
  return { api, sent, answered };
}

let updateSeq = Math.floor(Math.random() * 1_000_000_000);
function run(update: Omit<TelegramUpdate, "update_id">, opts: { telegram: TelegramApi; header?: string; secret?: string }) {
  const update_id = ++updateSeq;
  insertedUpdateIds.push(String(update_id));
  const full: TelegramUpdate = { update_id, ...update };
  return handleTelegramWebhook(JSON.stringify(full), opts.header ?? SECRET, {
    telegram: opts.telegram,
    env: { TELEGRAM_WEBHOOK_SECRET: opts.secret ?? SECRET },
  });
}

async function createUser(): Promise<string> {
  const suffix = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
  const id = `u_${suffix}`;
  await getAppDb().insert(userTable).values({ id, name: `TG ${suffix}`, email: `${suffix}@example.test` });
  createdUserIds.push(id);
  return id;
}

async function createTenant(): Promise<string> {
  const suffix = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
  const [row] = await getAppDb()
    .insert(tenants)
    .values({ name: `TG ${suffix}`, slug: `tg-test-${suffix}`, publicKey: `pk_test_tg_${suffix}`, settings: {} })
    .returning({ id: tenants.id });
  createdTenantIds.push(row!.id);
  return row!.id;
}

async function addMember(tenantId: string, userId: string, role: string, telegramUserId?: string) {
  await withTenant(tenantId, (tx) =>
    tx.insert(tenantMembers).values({ tenantId, userId, role, ...(telegramUserId ? { telegramUserId } : {}) }),
  );
}

async function addTelegramRoute(tenantId: string, chatId: number) {
  await withTenant(tenantId, (tx) =>
    tx.insert(notificationRoutes).values({ tenantId, event: "new_order", channel: "telegram", target: { chat_id: chatId } }),
  );
}

async function seedOrder(tenantId: string, status = "new"): Promise<string> {
  return withTenant(tenantId, async (tx) => {
    const [row] = await tx
      .insert(orders)
      .values({
        tenantId,
        status,
        items: [{ variant_id: crypto.randomUUID(), name: "Widget", option_values: {}, qty: 1, unit_price: "10.00" }],
        total: "10.00",
        currency: "GEL",
      })
      .returning({ id: orders.id });
    return row!.id;
  });
}

async function orderStatus(tenantId: string, id: string): Promise<string | null> {
  return withTenant(tenantId, async (tx) => {
    const { and, eq } = drizzleOperators();
    const rows = await tx.select({ status: orders.status }).from(orders).where(and(eq(orders.id, id), eq(orders.tenantId, tenantId))).limit(1);
    return rows[0]?.status ?? null;
  });
}

async function memberTelegramId(tenantId: string, userId: string): Promise<string | null> {
  return withTenant(tenantId, async (tx) => {
    const { and, eq } = drizzleOperators();
    const rows = await tx.select({ tg: tenantMembers.telegramUserId }).from(tenantMembers).where(and(eq(tenantMembers.tenantId, tenantId), eq(tenantMembers.userId, userId))).limit(1);
    return rows[0]?.tg ?? null;
  });
}

afterAll(async () => {
  const { sql } = drizzleOperators();
  const db = getAppDb();
  for (const id of insertedUpdateIds) {
    await db.execute(sql`delete from webhook_events where provider = 'telegram' and event_id = ${id}`);
  }
  for (const id of createdTenantIds) {
    await db.execute(sql`delete from tenants where id = ${id}`);
  }
  for (const id of createdUserIds) {
    await db.execute(sql`delete from "user" where id = ${id}`);
  }
  await import("@chaty/db").then((m) => m.closePools());
});

// ---------------------------------------------------------------------------

describe("secret_token verification", () => {
  it("503 when no secret is configured (cannot verify)", async () => {
    const { api } = fakeTelegram();
    const res = await handleTelegramWebhook(JSON.stringify({ update_id: 1 }), "anything", { telegram: api, env: {} });
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ error: "telegram_not_configured" });
  });

  it("401 when the header does not match the configured secret", async () => {
    const { api } = fakeTelegram();
    const res = await run({ message: { message_id: 1, chat: { id: 5, type: "private" }, text: "hi" } }, { telegram: api, header: "wrong" });
    expect(res.status).toBe(401);
    expect(res.body).toMatchObject({ error: "invalid_secret" });
  });

  it("processes when the header matches", async () => {
    const { api } = fakeTelegram();
    const res = await run({ message: { message_id: 1, chat: { id: 5, type: "private" }, text: "hello" } }, { telegram: api });
    expect(res.status).toBe(200);
  });
});

describe("/start nonce member-linking", () => {
  it("links on first use and refuses a replay (single-use)", async () => {
    const userId = await createUser();
    const tenantId = await createTenant();
    await addMember(tenantId, userId, "owner");
    const nonce = crypto.randomUUID().replace(/-/g, "") + crypto.randomUUID().replace(/-/g, "");
    await withTenant(tenantId, (tx) =>
      tx.insert(telegramLinkNonces).values({ nonce, tenantId, tenantMemberUserId: userId, expiresAt: new Date(Date.now() + 600_000) }),
    );

    const { api, sent } = fakeTelegram();
    const first = await run({ message: { message_id: 1, chat: { id: 42, type: "private" }, from: { id: 999 }, text: `/start ${nonce}` } }, { telegram: api });
    expect(first.body).toMatchObject({ linked: true });
    expect(await memberTelegramId(tenantId, userId)).toBe("999");
    expect(sent.length).toBeGreaterThan(0);

    // Replay with a DIFFERENT telegram user must NOT rebind (nonce consumed).
    const second = await run({ message: { message_id: 1, chat: { id: 43, type: "private" }, from: { id: 1000 }, text: `/start ${nonce}` } }, { telegram: api });
    expect(second.body).toMatchObject({ linked: false });
    expect(await memberTelegramId(tenantId, userId)).toBe("999");
  });

  it("rejects an unknown/expired nonce", async () => {
    const { api } = fakeTelegram();
    const res = await run({ message: { message_id: 1, chat: { id: 7, type: "private" }, from: { id: 1 }, text: "/start deadbeefdeadbeef" } }, { telegram: api });
    expect(res.body).toMatchObject({ linked: false, reason: "invalid_nonce" });
  });
});

describe("callback_query authorization (dual check)", () => {
  const CHAT_A = 111;
  const CHAT_B = 222;
  const cb = (orderId: string, chatId: number, fromId: number) => ({
    callback_query: { id: "cbq", from: { id: fromId }, message: { message_id: 9, chat: { id: chatId, type: "supergroup" as const } }, data: `cf:${orderId}` },
  });

  it("authorized owner in the right chat → order confirmed + audit event", async () => {
    const userId = await createUser();
    const tenantId = await createTenant();
    await addMember(tenantId, userId, "owner", "555");
    await addTelegramRoute(tenantId, CHAT_A);
    const orderId = await seedOrder(tenantId, "new");

    const { api, answered } = fakeTelegram();
    const res = await run(cb(orderId, CHAT_A, 555), { telegram: api });
    expect(res.body).toMatchObject({ authorized: true, status: "confirmed" });
    expect(await orderStatus(tenantId, orderId)).toBe("confirmed");
    expect(answered[0]?.text).toContain("confirmed");
  });

  it("rejects an UNLINKED user (no state change)", async () => {
    const userId = await createUser();
    const tenantId = await createTenant();
    await addMember(tenantId, userId, "owner", "555"); // a linked member exists
    await addTelegramRoute(tenantId, CHAT_A);
    const orderId = await seedOrder(tenantId, "new");

    const { api, answered } = fakeTelegram();
    const res = await run(cb(orderId, CHAT_A, 909090), { telegram: api }); // different from.id
    expect(res.body).toMatchObject({ authorized: false, reason: "not_linked" });
    expect(await orderStatus(tenantId, orderId)).toBe("new");
    expect(answered[0]?.showAlert).toBe(true);
  });

  it("rejects a CROSS-TENANT chat (button pressed in the wrong group)", async () => {
    const userId = await createUser();
    const tenantId = await createTenant();
    await addMember(tenantId, userId, "owner", "555");
    await addTelegramRoute(tenantId, CHAT_A); // tenant registered chat A
    const orderId = await seedOrder(tenantId, "new");

    const { api } = fakeTelegram();
    // linked member, but the callback's chat is B (not the order tenant's chat).
    const res = await run(cb(orderId, CHAT_B, 555), { telegram: api });
    expect(res.body).toMatchObject({ authorized: false, reason: "chat_mismatch" });
    expect(await orderStatus(tenantId, orderId)).toBe("new");
  });

  it("unknown order id → order_not_found, malformed data → unknown", async () => {
    const { api } = fakeTelegram();
    const missing = await run(cb(crypto.randomUUID(), CHAT_A, 1), { telegram: api });
    expect(missing.body).toMatchObject({ action: "order_not_found" });
    const bad = await run({ callback_query: { id: "x", from: { id: 1 }, message: { message_id: 1, chat: { id: 1, type: "group" } }, data: "garbage" } }, { telegram: api });
    expect(bad.body).toMatchObject({ action: "unknown" });
  });
});

describe("idempotency", () => {
  it("a retried update_id is a no-op", async () => {
    const { api } = fakeTelegram();
    const update: TelegramUpdate = { update_id: ++updateSeq, message: { message_id: 1, chat: { id: 5, type: "private" }, text: "hi" } };
    insertedUpdateIds.push(String(update.update_id));
    const body = JSON.stringify(update);
    const deps = { telegram: api, env: { TELEGRAM_WEBHOOK_SECRET: SECRET } };
    const first = await handleTelegramWebhook(body, SECRET, deps);
    const second = await handleTelegramWebhook(body, SECRET, deps);
    expect(first.body).not.toMatchObject({ duplicate: true });
    expect(second.body).toMatchObject({ duplicate: true });
  });
});
