/**
 * DB-backed group-inbox service tests (§11.1) — run against chaty_test with
 * throwaway tenants (removed in afterAll via the tenants FK cascade). The
 * Telegram transport is a recording fake (no network, no token); each service
 * opens its own withTenant so RLS is exercised on the real chaty_app path.
 *
 * Each test provisions its OWN tenant (newTenant()) so pool-group state never
 * bleeds across the position-ordered allocateTopic / ensureOrdersTopic picks.
 */
import {
  closePools,
  conversations,
  getAppDb,
  telegramGroups,
  tenants,
  withTenant,
} from "@chaty/db";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { drizzleOperators } from "../../products/operators";
import type {
  TelegramBotClient,
  TelegramChatMemberResult,
  TelegramGetChatResult,
} from "./client";
import {
  allocateTopic,
  captureGroup,
  ensureOrdersTopic,
  listGroups,
  refreshGroups,
  resolveConversationByTopic,
  setPool,
} from "./inbox";

const db = getAppDb();
const createdTenantIds: string[] = [];

async function newTenant(): Promise<string> {
  const suffix = randomUUID();
  const [row] = await db
    .insert(tenants)
    .values({
      name: "Telegram Inbox Test Shop",
      slug: `tg-inbox-test-${suffix}`,
      publicKey: `pk_test_tg_inbox_${suffix}`,
      settings: { currency: "usd" },
    })
    .returning({ id: tenants.id });
  createdTenantIds.push(row!.id);
  return row!.id;
}

afterAll(async () => {
  if (createdTenantIds.length > 0) {
    const { inArray } = drizzleOperators(db);
    await db.delete(tenants).where(inArray(tenants.id, createdTenantIds));
  }
  await closePools();
});

// ---------------------------------------------------------------------------
// Recording fake TelegramBotClient
// ---------------------------------------------------------------------------

interface FakeBotOptions {
  meId?: number;
  getChat?: (chatId: number | string) => TelegramGetChatResult;
  getChatMember?: (chatId: number | string, userId: number) => TelegramChatMemberResult;
  /** null → createForumTopic returns { ok:false }; otherwise a base thread id (auto-increments). */
  topicThreadBase?: number | null;
}

function makeFakeBot(opts: FakeBotOptions = {}) {
  const calls = {
    getMe: 0,
    getChat: [] as Array<number | string>,
    getChatMember: [] as Array<{ chatId: number | string; userId: number }>,
    createForumTopic: [] as Array<{ chatId: number | string; name: string }>,
    sendMessage: [] as Array<{ chatId: number | string; text: string; messageThreadId?: number }>,
    pinChatMessage: [] as Array<{ chatId: number | string; messageId: number }>,
  };
  let nextThread = typeof opts.topicThreadBase === "number" ? opts.topicThreadBase : 500;
  const bot: TelegramBotClient = {
    async getMe() {
      calls.getMe++;
      return { ok: true, id: opts.meId ?? 42, username: "test_bot" };
    },
    async setWebhook() {
      return { ok: true };
    },
    async deleteWebhook() {
      return { ok: true };
    },
    async sendMessage(chatId, text, o) {
      calls.sendMessage.push({
        chatId,
        text,
        ...(typeof o?.messageThreadId === "number" ? { messageThreadId: o.messageThreadId } : {}),
      });
      return { ok: true, messageId: 9000 + calls.sendMessage.length };
    },
    async getChat(chatId) {
      calls.getChat.push(chatId);
      return opts.getChat
        ? opts.getChat(chatId)
        : { ok: true, isForum: true, title: "Refreshed", type: "supergroup" };
    },
    async getChatMember(chatId, userId) {
      calls.getChatMember.push({ chatId, userId });
      return opts.getChatMember
        ? opts.getChatMember(chatId, userId)
        : { ok: true, status: "administrator", canManageTopics: true };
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

// ---------------------------------------------------------------------------
// Seed helpers
// ---------------------------------------------------------------------------

interface SeedGroup {
  chatId: string;
  title?: string | null;
  isForum?: boolean;
  botIsAdmin?: boolean;
  canManageTopics?: boolean;
  inPool?: boolean;
  position?: number;
  topicCount?: number;
  topicCapacity?: number;
}

async function seedGroup(tenantId: string, o: SeedGroup): Promise<string> {
  return withTenant(tenantId, async (tx) => {
    const [row] = await tx
      .insert(telegramGroups)
      .values({
        tenantId,
        chatId: o.chatId,
        title: o.title ?? null,
        isForum: o.isForum ?? false,
        botIsAdmin: o.botIsAdmin ?? false,
        canManageTopics: o.canManageTopics ?? false,
        inPool: o.inPool ?? false,
        position: o.position ?? 0,
        topicCount: o.topicCount ?? 0,
        ...(o.topicCapacity !== undefined ? { topicCapacity: o.topicCapacity } : {}),
      })
      .returning({ id: telegramGroups.id });
    return row!.id;
  });
}

async function seedConversation(tenantId: string): Promise<string> {
  return withTenant(tenantId, async (tx) => {
    const [row] = await tx
      .insert(conversations)
      .values({ tenantId, channel: "telegram" })
      .returning({ id: conversations.id });
    return row!.id;
  });
}

async function getGroup(tenantId: string, id: string) {
  return withTenant(tenantId, async (tx) => {
    return tx.query.telegramGroups.findFirst({
      where: (g, { and, eq }) => and(eq(g.tenantId, tenantId), eq(g.id, id)),
    });
  });
}

// A tenant is created eagerly in beforeAll only to fail fast on a bad TEST ENV.
beforeAll(async () => {
  await newTenant();
});

// ---------------------------------------------------------------------------

describe("captureGroup", () => {
  it("inserts on first sight and updates the title on conflict, keeping the id", async () => {
    const tenantId = await newTenant();
    const chatId = `-100${randomUUID().slice(0, 8)}`;
    const id1 = await captureGroup(tenantId, chatId, "Acme Support");
    expect(id1).toBeTruthy();
    const id2 = await captureGroup(tenantId, chatId, "Acme Support (renamed)");
    expect(id2).toBe(id1); // upsert, not a duplicate
    const row = await getGroup(tenantId, id1);
    expect(row!.title).toBe("Acme Support (renamed)");
  });
});

describe("refreshGroups", () => {
  it("stamps is_forum / admin / manage-topics and detected_at from Telegram", async () => {
    const tenantId = await newTenant();
    const chatId = `-100${randomUUID().slice(0, 8)}`;
    const id = await captureGroup(tenantId, chatId, null);
    // freshly captured: all flags default false, detected_at null
    const before = await getGroup(tenantId, id);
    expect(before!.isForum).toBe(false);
    expect(before!.botIsAdmin).toBe(false);
    expect(before!.detectedAt).toBeNull();

    const { bot, calls } = makeFakeBot({
      getChat: () => ({ ok: true, isForum: true, title: "Live Title", type: "supergroup" }),
      getChatMember: () => ({ ok: true, status: "administrator", canManageTopics: true }),
    });
    const refreshed = await refreshGroups(tenantId, bot);
    const g = refreshed.find((r) => r.id === id)!;
    expect(g.isForum).toBe(true);
    expect(g.botIsAdmin).toBe(true);
    expect(g.canManageTopics).toBe(true);
    expect(g.title).toBe("Live Title");
    expect(g.detectedAt).not.toBeNull();
    expect(calls.getMe).toBe(1);
    expect(calls.getChatMember.some((c) => c.userId === 42)).toBe(true);
  });

  it("clears manage-topics when the bot is only a member (not admin)", async () => {
    const tenantId = await newTenant();
    const chatId = `-100${randomUUID().slice(0, 8)}`;
    const id = await seedGroup(tenantId, { chatId, botIsAdmin: true, canManageTopics: true });
    const { bot } = makeFakeBot({
      getChat: () => ({ ok: true, isForum: true }),
      getChatMember: () => ({ ok: true, status: "member" }),
    });
    await refreshGroups(tenantId, bot);
    const g = await getGroup(tenantId, id);
    expect(g!.botIsAdmin).toBe(false);
    expect(g!.canManageTopics).toBe(false);
  });
});

describe("setPool", () => {
  it("sets in_pool + position by index and clears groups not listed", async () => {
    const tenantId = await newTenant();
    const a = await seedGroup(tenantId, { chatId: "-100a" });
    const b = await seedGroup(tenantId, { chatId: "-100b" });
    const c = await seedGroup(tenantId, { chatId: "-100c", inPool: true, position: 7 });
    const d = await seedGroup(tenantId, { chatId: "-100d" });

    // Pool = [b, a, c] in that order; d must be cleared.
    await setPool(tenantId, [b, a, c]);

    const [ga, gb, gc, gd] = await Promise.all([
      getGroup(tenantId, a),
      getGroup(tenantId, b),
      getGroup(tenantId, c),
      getGroup(tenantId, d),
    ]);
    expect([gb!.inPool, gb!.position]).toEqual([true, 0]);
    expect([ga!.inPool, ga!.position]).toEqual([true, 1]);
    expect([gc!.inPool, gc!.position]).toEqual([true, 2]);
    expect([gd!.inPool, gd!.position]).toEqual([false, 0]);

    // listGroups is pool-first, position asc.
    const listed = (await listGroups(tenantId)).map((g) => g.id);
    expect(listed).toEqual([b, a, c, d]);
  });

  it("rejects ids that do not belong to the tenant", async () => {
    const tenantId = await newTenant();
    await expect(setPool(tenantId, [randomUUID()])).rejects.toMatchObject({
      name: "CoreError",
      code: "validation",
    });
  });
});

describe("allocateTopic", () => {
  it("creates a topic, increments topic_count, and is idempotent per conversation", async () => {
    const tenantId = await newTenant();
    const groupId = await seedGroup(tenantId, {
      chatId: "-100alloc1",
      isForum: true,
      botIsAdmin: true,
      canManageTopics: true,
      inPool: true,
      position: 0,
    });
    const conversationId = await seedConversation(tenantId);
    const { bot, calls } = makeFakeBot({ topicThreadBase: 700 });

    const first = await allocateTopic(tenantId, conversationId, bot, { name: "Chat #1" });
    expect(first).toEqual({ groupChatId: "-100alloc1", topicId: 700 });
    expect(calls.createForumTopic).toHaveLength(1);
    expect(calls.createForumTopic[0]!.name).toBe("Chat #1");
    expect((await getGroup(tenantId, groupId))!.topicCount).toBe(1);

    // Second call returns the SAME binding without creating a new topic.
    const second = await allocateTopic(tenantId, conversationId, bot, { name: "Chat #1 again" });
    expect(second).toEqual(first);
    expect(calls.createForumTopic).toHaveLength(1); // not called again
    expect((await getGroup(tenantId, groupId))!.topicCount).toBe(1); // not bumped again
  });

  it("overflows to the next pool group when the primary is at capacity", async () => {
    const tenantId = await newTenant();
    const full = await seedGroup(tenantId, {
      chatId: "-100full",
      isForum: true,
      botIsAdmin: true,
      canManageTopics: true,
      inPool: true,
      position: 0,
      topicCount: 3,
      topicCapacity: 3, // topic_count < capacity is false → ineligible
    });
    const spill = await seedGroup(tenantId, {
      chatId: "-100spill",
      isForum: true,
      botIsAdmin: true,
      canManageTopics: true,
      inPool: true,
      position: 1,
      topicCount: 0,
      topicCapacity: 5000,
    });
    const conversationId = await seedConversation(tenantId);
    const { bot, calls } = makeFakeBot({ topicThreadBase: 800 });

    const res = await allocateTopic(tenantId, conversationId, bot, { name: "Overflow" });
    expect(res).toEqual({ groupChatId: "-100spill", topicId: 800 });
    // the topic was created in the SPILL group, not the full one
    expect(calls.createForumTopic).toEqual([{ chatId: "-100spill", name: "Overflow" }]);
    expect((await getGroup(tenantId, full))!.topicCount).toBe(3); // untouched
    expect((await getGroup(tenantId, spill))!.topicCount).toBe(1);
  });

  it("returns null when no pool group is eligible", async () => {
    const tenantId = await newTenant();
    // in the pool but NOT a forum → ineligible
    await seedGroup(tenantId, {
      chatId: "-100noforum",
      isForum: false,
      botIsAdmin: true,
      canManageTopics: true,
      inPool: true,
      position: 0,
    });
    const conversationId = await seedConversation(tenantId);
    const { bot, calls } = makeFakeBot();
    const res = await allocateTopic(tenantId, conversationId, bot, { name: "Nope" });
    expect(res).toBeNull();
    expect(calls.createForumTopic).toHaveLength(0); // never reached Telegram
  });
});

describe("resolveConversationByTopic", () => {
  it("round-trips an allocated (group, topic) back to the conversation id", async () => {
    const tenantId = await newTenant();
    await seedGroup(tenantId, {
      chatId: "-100resolve",
      isForum: true,
      botIsAdmin: true,
      canManageTopics: true,
      inPool: true,
      position: 0,
    });
    const conversationId = await seedConversation(tenantId);
    const { bot } = makeFakeBot({ topicThreadBase: 900 });
    const alloc = await allocateTopic(tenantId, conversationId, bot, { name: "Round trip" });
    expect(alloc).not.toBeNull();

    const found = await resolveConversationByTopic(tenantId, "-100resolve", alloc!.topicId);
    expect(found).toBe(conversationId);

    // wrong topic id / wrong chat id → null
    expect(await resolveConversationByTopic(tenantId, "-100resolve", 123456)).toBeNull();
    expect(await resolveConversationByTopic(tenantId, "-100nope", alloc!.topicId)).toBeNull();
  });
});

describe("ensureOrdersTopic", () => {
  it("creates + pins the Orders topic once, then is idempotent", async () => {
    const tenantId = await newTenant();
    const groupId = await seedGroup(tenantId, {
      chatId: "-100orders",
      isForum: true,
      botIsAdmin: true,
      canManageTopics: true,
      inPool: true,
      position: 0,
    });
    const { bot, calls } = makeFakeBot({ topicThreadBase: 111 });

    const first = await ensureOrdersTopic(tenantId, bot);
    expect(first).toEqual({ groupChatId: "-100orders", topicId: 111 });
    expect(calls.createForumTopic).toEqual([{ chatId: "-100orders", name: "Orders" }]);
    // intro message went into the new topic and was pinned
    expect(calls.sendMessage).toHaveLength(1);
    expect(calls.sendMessage[0]!.messageThreadId).toBe(111);
    expect(calls.pinChatMessage).toHaveLength(1);
    expect((await getGroup(tenantId, groupId))!.ordersTopicId).toBe(111);

    const second = await ensureOrdersTopic(tenantId, bot);
    expect(second).toEqual(first);
    expect(calls.createForumTopic).toHaveLength(1); // no second creation
    expect(calls.sendMessage).toHaveLength(1); // no second intro
  });

  it("returns null when there is no pool group", async () => {
    const tenantId = await newTenant();
    // a captured-but-not-pooled group is not a pool candidate
    await seedGroup(tenantId, { chatId: "-100unpooled", inPool: false });
    const { bot, calls } = makeFakeBot();
    expect(await ensureOrdersTopic(tenantId, bot)).toBeNull();
    expect(calls.createForumTopic).toHaveLength(0);
  });
});
