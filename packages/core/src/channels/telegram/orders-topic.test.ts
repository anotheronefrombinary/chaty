/**
 * DB-backed tests for the tenant-bot "Orders" topic delivery (§11.3 extension) —
 * run against chaty_test with throwaway tenants (removed in afterAll via the
 * tenants FK cascade). The Telegram transport is a recording FAKE (no network,
 * no token); channel_connections rows are seeded with ENCRYPTED credentials
 * (encryptCredential) so resolveTenantTelegramBotClient exercises the real
 * tenant-scoped decrypt path under RLS.
 *
 * Coverage:
 *   - resolveTenantTelegramBotClient: returns a client for an ACTIVE telegram
 *     connection; null when there is no active telegram connection.
 *   - notifyOrdersTopic: posts into the pinned Orders topic; no pool group →
 *     no-op; no telegram connection → no-op; a send failure never throws.
 */
import { randomUUID } from "node:crypto";
import {
  channelConnections,
  closePools,
  getAppDb,
  telegramGroups,
  tenants,
  withTenant,
} from "@chaty/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { encryptCredential } from "../../crypto/credential";
import { drizzleOperators } from "../../products/operators";
import type { TelegramBotClient } from "./client";
import {
  notifyOrdersTopic,
  resolveTenantTelegramBotClient,
} from "./orders-topic";

const db = getAppDb();
const createdTenantIds: string[] = [];

async function newTenant(): Promise<string> {
  const suffix = randomUUID();
  const [row] = await db
    .insert(tenants)
    .values({
      name: "Orders Topic Test Shop",
      slug: `tg-orders-topic-${suffix}`,
      publicKey: `pk_test_tg_orders_${suffix}`,
      settings: { currency: "usd" },
    })
    .returning({ id: tenants.id });
  createdTenantIds.push(row!.id);
  return row!.id;
}

/** Seed an ACTIVE telegram channel_connection with ENCRYPTED credentials. */
async function seedTelegramConnection(
  tenantId: string,
  opts: { botToken?: string; status?: string } = {},
): Promise<void> {
  const credentials = encryptCredential({
    botToken: opts.botToken ?? "111:AA-orders-topic-token",
    secretToken: "secret-abc",
  });
  await withTenant(tenantId, async (tx) => {
    await tx.insert(channelConnections).values({
      tenantId,
      platform: "telegram",
      credentials,
      externalRef: "orders_bot",
      status: opts.status ?? "active",
    });
  });
}

/** Seed an eligible capacity-pool forum group (so ensureOrdersTopic can allocate). */
async function seedPoolGroup(
  tenantId: string,
  opts: { ordersTopicId?: number } = {},
): Promise<string> {
  return withTenant(tenantId, async (tx) => {
    const [row] = await tx
      .insert(telegramGroups)
      .values({
        tenantId,
        chatId: `-100${randomUUID().slice(0, 8)}`,
        title: "Support",
        isForum: true,
        botIsAdmin: true,
        canManageTopics: true,
        inPool: true,
        position: 0,
        ...(opts.ordersTopicId !== undefined ? { ordersTopicId: opts.ordersTopicId } : {}),
      })
      .returning({ id: telegramGroups.id });
    return row!.id;
  });
}

interface FakeBotOptions {
  /** null → createForumTopic fails; otherwise a base thread id (auto-increments). */
  topicThreadBase?: number | null;
  /** make sendMessage throw (proves best-effort swallow). */
  sendThrows?: boolean;
}

function makeFakeBot(opts: FakeBotOptions = {}) {
  const calls = {
    createForumTopic: [] as Array<{ chatId: number | string; name: string }>,
    sendMessage: [] as Array<{ chatId: number | string; text: string; messageThreadId?: number }>,
    pinChatMessage: [] as Array<{ chatId: number | string; messageId: number }>,
  };
  let nextThread = typeof opts.topicThreadBase === "number" ? opts.topicThreadBase : 700;
  const bot: TelegramBotClient = {
    async getMe() {
      return { ok: true, id: 42, username: "orders_bot" };
    },
    async setWebhook() {
      return { ok: true };
    },
    async deleteWebhook() {
      return { ok: true };
    },
    async sendMessage(chatId, text, o) {
      if (opts.sendThrows) throw new Error("network down");
      calls.sendMessage.push({
        chatId,
        text,
        ...(typeof o?.messageThreadId === "number" ? { messageThreadId: o.messageThreadId } : {}),
      });
      return { ok: true, messageId: 9000 + calls.sendMessage.length };
    },
    async getChat() {
      return { ok: true, isForum: true, title: "Support", type: "supergroup" };
    },
    async getChatMember() {
      return { ok: true, status: "administrator", canManageTopics: true };
    },
    async createForumTopic(chatId, name) {
      calls.createForumTopic.push({ chatId, name });
      if (opts.topicThreadBase === null) return { ok: false, error: "not enough rights" };
      return { ok: true, threadId: nextThread++ };
    },
    async pinChatMessage(chatId, messageId) {
      calls.pinChatMessage.push({ chatId, messageId });
      return { ok: true };
    },
  };
  return { bot, calls };
}

beforeAll(async () => {
  // Fail fast on a bad TEST ENV before the per-test tenants are provisioned.
  await newTenant();
});

afterAll(async () => {
  if (createdTenantIds.length > 0) {
    const { inArray } = drizzleOperators(db);
    await db.delete(tenants).where(inArray(tenants.id, createdTenantIds));
  }
  await closePools();
});

// ---------------------------------------------------------------------------

describe("resolveTenantTelegramBotClient", () => {
  it("returns a client for an active telegram connection (decrypts the token)", async () => {
    const tenantId = await newTenant();
    await seedTelegramConnection(tenantId);
    const client = await resolveTenantTelegramBotClient(tenantId);
    expect(client).not.toBeNull();
    // A usable Bot API client (the real HttpTelegramBotClient built from the token).
    expect(typeof client!.sendMessage).toBe("function");
  });

  it("returns null when the tenant has no active telegram connection", async () => {
    const tenantId = await newTenant();
    expect(await resolveTenantTelegramBotClient(tenantId)).toBeNull();
  });

  it("returns null when the only telegram connection is not active", async () => {
    const tenantId = await newTenant();
    await seedTelegramConnection(tenantId, { status: "disabled" });
    expect(await resolveTenantTelegramBotClient(tenantId)).toBeNull();
  });
});

describe("notifyOrdersTopic", () => {
  it("posts the alert into the pinned Orders topic", async () => {
    const tenantId = await newTenant();
    await seedPoolGroup(tenantId);
    const { bot, calls } = makeFakeBot();

    await notifyOrdersTopic(
      tenantId,
      { kind: "new_order", text: "🛒 New order #abcd1234" },
      { resolveBotClient: async () => bot },
    );

    // ensureOrdersTopic created + pinned an intro; our alert is the LAST send.
    const alert = calls.sendMessage.find((m) => m.text.includes("🛒 New order #abcd1234"));
    expect(alert).toBeDefined();
    expect(typeof alert!.messageThreadId).toBe("number");
    // Same forum topic the intro/pin used.
    const created = calls.createForumTopic[0];
    expect(created?.name).toBe("Orders");
    expect(alert!.messageThreadId).toBe(700);
  });

  it("is a no-op when the tenant has no pool group (ensureOrdersTopic → null)", async () => {
    const tenantId = await newTenant();
    const { bot, calls } = makeFakeBot();

    await notifyOrdersTopic(
      tenantId,
      { kind: "new_order", text: "🛒 New order #nopool" },
      { resolveBotClient: async () => bot },
    );

    expect(calls.createForumTopic).toHaveLength(0);
    expect(calls.sendMessage).toHaveLength(0);
  });

  it("is a no-op when the tenant has no telegram connection (default resolver)", async () => {
    const tenantId = await newTenant();
    await seedPoolGroup(tenantId);
    // No channel_connection seeded → default resolver returns null → no-op, no throw.
    await expect(
      notifyOrdersTopic(tenantId, { kind: "new_order", text: "🛒 New order #noconn" }),
    ).resolves.toBeUndefined();
  });

  it("swallows a send failure (best-effort, never throws)", async () => {
    const tenantId = await newTenant();
    // Pre-seed the orders topic so ensureOrdersTopic short-circuits and the
    // ALERT send is the call that throws.
    await seedPoolGroup(tenantId, { ordersTopicId: 321 });
    const { bot } = makeFakeBot({ sendThrows: true });

    await expect(
      notifyOrdersTopic(
        tenantId,
        { kind: "status_change", text: "📦 Order #abcd1234 pending → shipped" },
        { resolveBotClient: async () => bot },
      ),
    ).resolves.toBeUndefined();
  });
});
