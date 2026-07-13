/**
 * DB-backed tests for the Telegram two-way topic BRIDGE (§11.1) — run against
 * chaty_test with throwaway tenants (tenants FK cascade cleanup). The Telegram
 * transport is a recording FAKE (TelegramBotClient) and the channel adapter is a
 * recording fake, so nothing hits the network or a real token; every service
 * opens its own withTenant, so RLS runs on the real chaty_app path.
 *
 * Covered:
 *   - operator reply relays the operator's text to the CUSTOMER and flips the
 *     conversation to human-takeover ('human');
 *   - "/resume" flips it back to 'ai' and confirms in the topic;
 *   - mirror posts the 👤 customer + 🤖 agent lines into the allocated topic;
 *   - with NO pool group the mirror is a no-op (additive guarantee).
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  closePools,
  conversations,
  endUsers,
  getAppDb,
  telegramGroups,
  tenants,
  withTenant,
} from "@chaty/db";
import { drizzleOperators } from "../../products/operators";
import type {
  ChannelAdapter,
  ChannelConnection,
  ChannelSendResult,
} from "../types";
import type { TelegramBotClient } from "./client";
import { channelAnonId } from "../store";
import { allocateTopic } from "./inbox";
import {
  customerTopicLabel,
  handleOperatorReply,
  mirrorInboundToTopic,
} from "./bridge";

const db = getAppDb();
const createdTenantIds: string[] = [];

async function newTenant(): Promise<string> {
  const suffix = randomUUID();
  const [row] = await db
    .insert(tenants)
    .values({
      name: "Bridge Test Shop",
      slug: `tg-bridge-${suffix}`,
      publicKey: `pk_test_tg_bridge_${suffix}`,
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
// Recording fakes
// ---------------------------------------------------------------------------

function makeFakeBot(topicThreadBase = 700) {
  const sends: Array<{ chatId: number | string; text: string; messageThreadId?: number }> = [];
  const created: Array<{ chatId: number | string; name: string }> = [];
  let nextThread = topicThreadBase;
  const bot: TelegramBotClient = {
    async getMe() {
      return { ok: true, id: 42, username: "bridge_bot" };
    },
    async setWebhook() {
      return { ok: true };
    },
    async deleteWebhook() {
      return { ok: true };
    },
    async sendMessage(chatId, text, o) {
      sends.push({
        chatId,
        text,
        ...(typeof o?.messageThreadId === "number" ? { messageThreadId: o.messageThreadId } : {}),
      });
      return { ok: true, messageId: 9000 + sends.length };
    },
    async getChat() {
      return { ok: true, isForum: true, type: "supergroup" };
    },
    async getChatMember() {
      return { ok: true, status: "administrator", canManageTopics: true };
    },
    async createForumTopic(chatId, name) {
      created.push({ chatId, name });
      return { ok: true, threadId: nextThread++ };
    },
    async pinChatMessage() {
      return { ok: true };
    },
  };
  return { bot, sends, created };
}

/** A fake channel adapter recording only the customer-relay sendMessage calls. */
function makeFakeAdapter() {
  const sends: Array<{ externalUserId: string; text: string }> = [];
  const adapter: ChannelAdapter = {
    platform: "telegram",
    verifyWebhook() {
      return { ok: true };
    },
    parseInbound() {
      return [];
    },
    async sendMessage(_conn, externalUserId, text): Promise<ChannelSendResult> {
      sends.push({ externalUserId, text });
      return { ok: true };
    },
  };
  return { adapter, sends };
}

function fakeConnection(tenantId: string): ChannelConnection {
  return {
    id: randomUUID(),
    tenantId,
    platform: "telegram",
    externalRef: "bridge_bot",
    status: "active",
    credentials: { botToken: "t", secretToken: "s" },
  };
}

// ---------------------------------------------------------------------------
// Seed helpers
// ---------------------------------------------------------------------------

async function seedPoolGroup(tenantId: string, chatId: string): Promise<string> {
  return withTenant(tenantId, async (tx) => {
    const [row] = await tx
      .insert(telegramGroups)
      .values({
        tenantId,
        chatId,
        title: "Support",
        isForum: true,
        botIsAdmin: true,
        canManageTopics: true,
        inPool: true,
        position: 0,
      })
      .returning({ id: telegramGroups.id });
    return row!.id;
  });
}

/** A conversation bound to a telegram end_user with external id `externalUserId`. */
async function seedConversationWithCustomer(
  tenantId: string,
  externalUserId: string,
  name: string | null,
): Promise<string> {
  return withTenant(tenantId, async (tx) => {
    const [eu] = await tx
      .insert(endUsers)
      .values({ tenantId, anonId: channelAnonId("telegram", externalUserId), ...(name ? { name } : {}) })
      .returning({ id: endUsers.id });
    const [convo] = await tx
      .insert(conversations)
      .values({ tenantId, endUserId: eu!.id, channel: "telegram", status: "ai" })
      .returning({ id: conversations.id });
    return convo!.id;
  });
}

async function convoStatus(tenantId: string, conversationId: string): Promise<string | undefined> {
  return withTenant(tenantId, async (tx) => {
    const c = await tx.query.conversations.findFirst({
      columns: { status: true },
      where: (x, { and, eq }) => and(eq(x.id, conversationId), eq(x.tenantId, tenantId)),
    });
    return c?.status;
  });
}

async function assistantMessages(tenantId: string, conversationId: string): Promise<string[]> {
  return withTenant(tenantId, async (tx) => {
    const rows = await tx.query.messages.findMany({
      columns: { content: true },
      where: (m, { and, eq }) =>
        and(eq(m.tenantId, tenantId), eq(m.conversationId, conversationId), eq(m.role, "assistant")),
    });
    return rows.map((r) => r.content ?? "");
  });
}

function supergroupUpdate(groupChatId: string, topicId: number, text: string): Record<string, unknown> {
  return {
    update_id: Math.floor(Math.random() * 1_000_000),
    message: {
      message_id: Math.floor(Math.random() * 1_000_000),
      from: { id: 555, is_bot: false, first_name: "Op" },
      chat: { id: Number(groupChatId), type: "supergroup", title: "Support" },
      message_thread_id: topicId,
      text,
    },
  };
}

beforeAll(async () => {
  await newTenant(); // fail fast on a bad TEST ENV
});

// ---------------------------------------------------------------------------

describe("handleOperatorReply", () => {
  it("relays the operator's text to the customer and flips status to human-takeover", async () => {
    const tenantId = await newTenant();
    const groupChatId = "-1001111";
    await seedPoolGroup(tenantId, groupChatId);
    const conversationId = await seedConversationWithCustomer(tenantId, "777", "Nino");
    const { bot } = makeFakeBot();
    const topic = await allocateTopic(tenantId, conversationId, bot, { name: "Nino" });
    expect(topic).not.toBeNull();

    const { adapter, sends } = makeFakeAdapter();
    const update = supergroupUpdate(groupChatId, topic!.topicId, "Hi, a human here — we ship tomorrow.");

    const res = await handleOperatorReply(update, {
      tenantId,
      connection: fakeConnection(tenantId),
      adapter,
      botClient: bot,
    });

    expect(res).toEqual({ handled: true, action: "relayed", conversationId });
    // relayed to the CUSTOMER's telegram id (stripped from the anon mapping).
    expect(sends).toEqual([{ externalUserId: "777", text: "Hi, a human here — we ship tomorrow." }]);
    // AI paused (human takeover) so the dispatcher stops answering.
    expect(await convoStatus(tenantId, conversationId)).toBe("human");
    // the operator line is persisted as an assistant-role message.
    expect(await assistantMessages(tenantId, conversationId)).toContain(
      "Hi, a human here — we ship tomorrow.",
    );
  });

  it('"/resume" flips the conversation back to \'ai\' and confirms in the topic', async () => {
    const tenantId = await newTenant();
    const groupChatId = "-1002222";
    await seedPoolGroup(tenantId, groupChatId);
    const conversationId = await seedConversationWithCustomer(tenantId, "888", null);
    const { bot, sends: botSends } = makeFakeBot();
    const topic = await allocateTopic(tenantId, conversationId, bot, { name: "Customer" });
    // take it over first so /resume has something to undo.
    await withTenant(tenantId, async (tx) => {
      const { and, eq } = drizzleOperators();
      await tx
        .update(conversations)
        .set({ status: "human" })
        .where(and(eq(conversations.id, conversationId), eq(conversations.tenantId, tenantId)));
    });

    const { adapter, sends: customerSends } = makeFakeAdapter();
    const update = supergroupUpdate(groupChatId, topic!.topicId, "/resume");

    const res = await handleOperatorReply(update, {
      tenantId,
      connection: fakeConnection(tenantId),
      adapter,
      botClient: bot,
    });

    expect(res).toEqual({ handled: true, action: "resumed", conversationId });
    expect(await convoStatus(tenantId, conversationId)).toBe("ai");
    expect(customerSends).toHaveLength(0); // nothing relayed to the customer
    // a confirmation was posted INTO the topic (not the orders-topic intro).
    const confirm = botSends.find((s) => s.messageThreadId === topic!.topicId && s.text.includes("resumed"));
    expect(confirm).toBeTruthy();
  });

  it("returns handled:false for a supergroup message whose topic isn't bound to a conversation", async () => {
    const tenantId = await newTenant();
    const { adapter, sends } = makeFakeAdapter();
    const { bot } = makeFakeBot();
    // no group/topic seeded → resolveConversationByTopic finds nothing.
    const res = await handleOperatorReply(supergroupUpdate("-1009999", 424242, "hello team"), {
      tenantId,
      connection: fakeConnection(tenantId),
      adapter,
      botClient: bot,
    });
    expect(res).toEqual({ handled: false });
    expect(sends).toHaveLength(0);
  });
});

describe("mirrorInboundToTopic", () => {
  it("posts the customer 👤 line and the agent 🤖 line into the allocated topic", async () => {
    const tenantId = await newTenant();
    const groupChatId = "-1003333";
    await seedPoolGroup(tenantId, groupChatId);
    const conversationId = await seedConversationWithCustomer(tenantId, "999", "Data");
    const { bot, sends, created } = makeFakeBot(500);

    const ok = await mirrorInboundToTopic({ tenantId, botClient: bot }, conversationId, {
      label: customerTopicLabel("Data", conversationId),
      customerText: "do you deliver to Batumi?",
      agentText: "Yes, we deliver to Batumi.",
    });

    expect(ok).toBe(true);
    expect(created).toHaveLength(1); // topic allocated on first use
    const topicId = 500;
    expect(sends).toEqual([
      { chatId: groupChatId, text: "👤 do you deliver to Batumi?", messageThreadId: topicId },
      { chatId: groupChatId, text: "🤖 Yes, we deliver to Batumi.", messageThreadId: topicId },
    ]);
  });

  it("posts only the customer line when there is no agent reply", async () => {
    const tenantId = await newTenant();
    const groupChatId = "-1004444";
    await seedPoolGroup(tenantId, groupChatId);
    const conversationId = await seedConversationWithCustomer(tenantId, "1000", null);
    const { bot, sends } = makeFakeBot(600);

    const ok = await mirrorInboundToTopic({ tenantId, botClient: bot }, conversationId, {
      label: customerTopicLabel(null, conversationId),
      customerText: "hi",
    });

    expect(ok).toBe(true);
    expect(sends).toEqual([{ chatId: groupChatId, text: "👤 hi", messageThreadId: 600 }]);
  });

  it("is a no-op when the tenant has no eligible pool group", async () => {
    const tenantId = await newTenant();
    const conversationId = await seedConversationWithCustomer(tenantId, "1234", null);
    const { bot, sends, created } = makeFakeBot();

    const ok = await mirrorInboundToTopic({ tenantId, botClient: bot }, conversationId, {
      label: "Customer",
      customerText: "hi",
      agentText: "hello",
    });

    expect(ok).toBe(false); // allocateTopic returned null → nothing sent
    expect(created).toHaveLength(0);
    expect(sends).toHaveLength(0);
  });
});
