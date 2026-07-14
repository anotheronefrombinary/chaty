/**
 * DB-backed ask-a-human help-service tests (§11.1 / §11.4) — run against
 * chaty_test with throwaway tenants (removed in afterAll via the tenants FK
 * cascade). The Telegram transport is a recording fake (no network, no token);
 * each service opens its own withTenant so RLS is exercised on the real
 * chaty_app path.
 *
 * Each test provisions its OWN tenant (newTenant()) so pool-group / helpcenter
 * state never bleeds across tests.
 */
import { randomUUID } from "node:crypto";
import {
  closePools,
  conversations,
  getAppDb,
  telegramGroups,
  telegramHelpRequests,
  tenants,
  withTenant,
} from "@chaty/db";
import { afterAll, describe, expect, it } from "vitest";
import { drizzleOperators } from "../../products/operators";
import type { TelegramBotClient } from "./client";
import {
  dueHoldingRequests,
  markHoldingSent,
  pendingHelpRequestFor,
  postHelpQuestion,
  resolveHelpReply,
} from "./help";

const db = getAppDb();
const createdTenantIds: string[] = [];

async function newTenant(): Promise<string> {
  const suffix = randomUUID();
  const [row] = await db
    .insert(tenants)
    .values({
      name: "Telegram Help Test Shop",
      slug: `tg-help-test-${suffix}`,
      publicKey: `pk_test_tg_help_${suffix}`,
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
  /** null → createForumTopic fails; otherwise a base thread id (auto-increments). */
  topicThreadBase?: number | null;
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
      return { ok: true, id: 42, username: "help_bot" };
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

// ---------------------------------------------------------------------------
// Seed helpers
// ---------------------------------------------------------------------------

/** Seed an eligible primary pool group; optionally pre-set its helpcenter topic
 *  so ensureHelpcenterTopic short-circuits and the question send is deterministic. */
async function seedPoolGroup(
  tenantId: string,
  opts: { helpcenterTopicId?: number } = {},
): Promise<{ groupId: string; chatId: string }> {
  const chatId = `-100${randomUUID().slice(0, 8)}`;
  const groupId = await withTenant(tenantId, async (tx) => {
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
        ...(opts.helpcenterTopicId !== undefined
          ? { helpcenterTopicId: opts.helpcenterTopicId }
          : {}),
      })
      .returning({ id: telegramGroups.id });
    return row!.id;
  });
  return { groupId, chatId };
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

async function getHelpRequest(tenantId: string, requestId: string) {
  return withTenant(tenantId, async (tx) => {
    return tx.query.telegramHelpRequests.findFirst({
      where: (r, { and, eq }) => and(eq(r.tenantId, tenantId), eq(r.id, requestId)),
    });
  });
}

// ---------------------------------------------------------------------------

describe("postHelpQuestion", () => {
  it("posts into the helpcenter topic and records a pending request", async () => {
    const tenantId = await newTenant();
    const { chatId } = await seedPoolGroup(tenantId, { helpcenterTopicId: 555 });
    const conversationId = await seedConversation(tenantId);
    const { bot, calls } = makeFakeBot();

    const posted = await postHelpQuestion(
      tenantId,
      conversationId,
      { customerQuestion: "Do you ship to Batumi?", askText: "Do we ship to Batumi?" },
      bot,
    );

    expect(posted).not.toBeNull();
    // Topic pre-seeded → no create, exactly one send (the question) into thread 555.
    expect(calls.createForumTopic).toHaveLength(0);
    expect(calls.sendMessage).toHaveLength(1);
    const sent = calls.sendMessage[0]!;
    expect(sent.chatId).toBe(chatId);
    expect(sent.messageThreadId).toBe(555);
    expect(sent.text).toContain("Do you ship to Batumi?"); // customer question echoed
    expect(sent.text).toContain("Do we ship to Batumi?"); // the ask
    expect(sent.text).toContain("↩️"); // reply hint

    expect(posted!.groupChatId).toBe(chatId);
    expect(posted!.topicId).toBe(555);
    expect(posted!.messageId).toBe(9001);

    // The row is the source of truth: pending, correlatable by (group, msgId).
    const row = await getHelpRequest(tenantId, posted!.requestId);
    expect(row?.status).toBe("pending");
    expect(row?.question).toBe("Do we ship to Batumi?");
    expect(row?.groupChatId).toBe(chatId);
    expect(row?.topicId).toBe(555);
    expect(row?.questionMessageId).toBe(9001);
    expect(row?.answer).toBeNull();
  });

  it("creates the helpcenter topic on first use and posts into it", async () => {
    const tenantId = await newTenant();
    await seedPoolGroup(tenantId); // no helpcenterTopicId → ensureHelpcenterTopic creates it
    const conversationId = await seedConversation(tenantId);
    const { bot, calls } = makeFakeBot({ topicThreadBase: 700 });

    const posted = await postHelpQuestion(
      tenantId,
      conversationId,
      { customerQuestion: "Q?", askText: "ask?" },
      bot,
    );

    expect(posted).not.toBeNull();
    expect(calls.createForumTopic[0]?.name).toBe("AI Agent Helpcenter");
    expect(posted!.topicId).toBe(700);
    // The question lands in the freshly created topic (after the intro send).
    const question = calls.sendMessage.find((m) => m.text.includes("ask?"));
    expect(question?.messageThreadId).toBe(700);
  });

  it("returns null when the tenant has no pool group", async () => {
    const tenantId = await newTenant();
    const conversationId = await seedConversation(tenantId);
    const { bot, calls } = makeFakeBot();

    const posted = await postHelpQuestion(
      tenantId,
      conversationId,
      { customerQuestion: "Q?", askText: "ask?" },
      bot,
    );

    expect(posted).toBeNull();
    expect(calls.sendMessage).toHaveLength(0);
    expect(calls.createForumTopic).toHaveLength(0);
  });
});

describe("resolveHelpReply", () => {
  it("matches a pending request by (group, msgId) → answered, and is idempotent", async () => {
    const tenantId = await newTenant();
    const { chatId } = await seedPoolGroup(tenantId, { helpcenterTopicId: 555 });
    const conversationId = await seedConversation(tenantId);
    const { bot } = makeFakeBot();

    const posted = await postHelpQuestion(
      tenantId,
      conversationId,
      { customerQuestion: "Do you ship to Batumi?", askText: "Do we ship to Batumi?" },
      bot,
    );
    expect(posted).not.toBeNull();

    const resolved = await resolveHelpReply(tenantId, chatId, posted!.messageId, "Yes, 2-3 days.");
    expect(resolved).not.toBeNull();
    expect(resolved!.requestId).toBe(posted!.requestId);
    expect(resolved!.conversationId).toBe(conversationId);
    expect(resolved!.question).toBe("Do we ship to Batumi?");

    // Persisted: answered + answer stored.
    const row = await getHelpRequest(tenantId, posted!.requestId);
    expect(row?.status).toBe("answered");
    expect(row?.answer).toBe("Yes, 2-3 days.");
    expect(row?.answeredAt).not.toBeNull();

    // A second reply to the same message is a no-op → null.
    const second = await resolveHelpReply(tenantId, chatId, posted!.messageId, "ignored");
    expect(second).toBeNull();
    const after = await getHelpRequest(tenantId, posted!.requestId);
    expect(after?.answer).toBe("Yes, 2-3 days."); // unchanged
  });

  it("returns null when no request matches the (group, msgId)", async () => {
    const tenantId = await newTenant();
    const { chatId } = await seedPoolGroup(tenantId, { helpcenterTopicId: 555 });
    expect(await resolveHelpReply(tenantId, chatId, 424242, "hi")).toBeNull();
  });
});

describe("pendingHelpRequestFor", () => {
  it("is true while a request is pending, false otherwise", async () => {
    const tenantId = await newTenant();
    const { chatId } = await seedPoolGroup(tenantId, { helpcenterTopicId: 555 });
    const conversationId = await seedConversation(tenantId);
    const otherConversationId = await seedConversation(tenantId);
    const { bot } = makeFakeBot();

    // No request yet.
    expect(await pendingHelpRequestFor(tenantId, conversationId)).toBe(false);

    const posted = await postHelpQuestion(
      tenantId,
      conversationId,
      { customerQuestion: "Q?", askText: "ask?" },
      bot,
    );
    expect(await pendingHelpRequestFor(tenantId, conversationId)).toBe(true);
    // Scoped to the conversation — a sibling conversation is unaffected.
    expect(await pendingHelpRequestFor(tenantId, otherConversationId)).toBe(false);

    // Once answered it is no longer pending.
    await resolveHelpReply(tenantId, chatId, posted!.messageId, "answered");
    expect(await pendingHelpRequestFor(tenantId, conversationId)).toBe(false);
  });
});

describe("dueHoldingRequests / markHoldingSent", () => {
  it("lists still-pending requests past the cutoff and stamps holding once", async () => {
    const tenantId = await newTenant();
    await seedPoolGroup(tenantId, { helpcenterTopicId: 555 });
    const conversationId = await seedConversation(tenantId);
    const { bot } = makeFakeBot();

    const posted = await postHelpQuestion(
      tenantId,
      conversationId,
      { customerQuestion: "Q?", askText: "ask?" },
      bot,
    );
    expect(posted).not.toBeNull();

    // Cutoff BEFORE the row's created_at → not yet due.
    const past = new Date(Date.now() - 60_000);
    expect(await dueHoldingRequests(tenantId, past)).toHaveLength(0);

    // Cutoff AFTER the row's created_at → due.
    const future = new Date(Date.now() + 60_000);
    const due = await dueHoldingRequests(tenantId, future);
    expect(due).toHaveLength(1);
    expect(due[0]).toEqual({ requestId: posted!.requestId, conversationId });

    // Stamp it → no longer due (holding sent only once).
    await markHoldingSent(tenantId, posted!.requestId);
    expect(await dueHoldingRequests(tenantId, future)).toHaveLength(0);

    const row = await getHelpRequest(tenantId, posted!.requestId);
    expect(row?.holdingSentAt).not.toBeNull();
  });

  it("excludes answered requests from the due list", async () => {
    const tenantId = await newTenant();
    const { chatId } = await seedPoolGroup(tenantId, { helpcenterTopicId: 555 });
    const conversationId = await seedConversation(tenantId);
    const { bot } = makeFakeBot();

    const posted = await postHelpQuestion(
      tenantId,
      conversationId,
      { customerQuestion: "Q?", askText: "ask?" },
      bot,
    );
    await resolveHelpReply(tenantId, chatId, posted!.messageId, "done");

    const future = new Date(Date.now() + 60_000);
    expect(await dueHoldingRequests(tenantId, future)).toHaveLength(0);
  });
});
