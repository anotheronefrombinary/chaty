/**
 * Per-connection Telegram customer-bot webhook tests (SPEC §11.1) against the
 * live `chaty` DB with throwaway tenants (tenants FK cascade cleanup), same
 * posture as the platform webhook.test.ts. The Bot API client is a FAKE (via the
 * real adapter's injectable clientFactory), and the agent is a FAKE runner — so
 * nothing hits the network or the model. We prove the route contract:
 *   - a verified inbound Update → the agent runs → sendMessage is called with the
 *     vetted reply, one credit is charged, both messages persist;
 *   - a secret_token mismatch is rejected (401), nothing sent;
 *   - an unknown connectionId → 404;
 *   - an at-least-once duplicate delivery is a no-op (one charge, one reply);
 *   - the credential decrypt path: an undecryptable connection is a clean 200
 *     no-op (never a crash), and a real ENCRYPTED connection resolves + verifies.
 */
import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";
import {
  channelConnections,
  closePools,
  getAppDb,
  orders,
  telegramGroups,
  tenants,
  webhookEvents,
  withTenant,
} from "@chaty/db";
import {
  confirmOrder,
  createProduct,
  drizzleOperators,
  encryptCredential,
  previewOrder,
  TelegramChannelAdapter,
  type ChannelAgentRunInput,
  type ChannelAgentRunner,
  type ConfirmOrderResult,
  type TelegramBotClientFactory,
} from "@chaty/core";
// The webhook's 5xx path routes through captureServerException (§14.5). Spy on it
// so the test proves the wiring without loading the Sentry SDK.
vi.mock("../../../../lib/observability", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../../lib/observability")>();
  return { ...actual, captureServerException: vi.fn() };
});
import { captureServerException } from "../../../../lib/observability";
import { handleCustomerTelegramWebhook } from "./_lib";

const db = getAppDb();
const createdTenantIds: string[] = [];
const createdEventIds: string[] = [];
const SECRET = "z".repeat(64);
const BOT_TOKEN = "246810121:AA-webhook-token-abcdefghijklmnopqrst";

async function makeTenant(creditBalance = 5): Promise<string> {
  const suffix = randomUUID();
  const [row] = await db
    .insert(tenants)
    .values({
      name: "TG Channel Test",
      slug: `tg-chan-${suffix}`,
      publicKey: `pk_test_tgchan_${suffix}`,
      creditBalance,
      settings: { currency: "usd" },
    })
    .returning({ id: tenants.id });
  createdTenantIds.push(row!.id);
  return row!.id;
}

async function insertConnection(
  tenantId: string,
  opts: { credentials: string; status?: string; externalRef?: string } ,
): Promise<string> {
  return withTenant(tenantId, async (tx) => {
    const [row] = await tx
      .insert(channelConnections)
      .values({
        tenantId,
        platform: "telegram",
        credentials: opts.credentials,
        externalRef: opts.externalRef ?? `bot_${randomUUID().slice(0, 8)}`,
        status: opts.status ?? "active",
      })
      .returning({ id: channelConnections.id });
    return row!.id;
  });
}

/** An active, correctly-encrypted telegram connection for `tenantId`. */
async function encryptedConnection(tenantId: string): Promise<string> {
  const credentials = encryptCredential({ botToken: BOT_TOKEN, secretToken: SECRET });
  return insertConnection(tenantId, { credentials });
}

/** The real adapter, but its Bot API client is a recording fake. */
function spyAdapter() {
  const sends: Array<{ token: string; chatId: number | string; text: string }> = [];
  const clientFactory: TelegramBotClientFactory = (token) => ({
    async getMe() {
      return { ok: true, username: "b" };
    },
    async setWebhook() {
      return { ok: true };
    },
    async deleteWebhook() {
      return { ok: true };
    },
    async sendMessage(chatId, text) {
      sends.push({ token, chatId, text });
      return { ok: true, messageId: 1 };
    },
    async getChat() {
      return { ok: true };
    },
    async getChatMember() {
      return { ok: true };
    },
    async createForumTopic() {
      return { ok: true };
    },
    async pinChatMessage() {
      return { ok: true };
    },
  });
  return { adapter: new TelegramChannelAdapter({ clientFactory }), sends };
}

function fakeRunner(reply = "Yes, we deliver to Batumi."): ChannelAgentRunner & { calls: number } {
  const fn: ChannelAgentRunner = async () => {
    runner.calls++;
    return { text: reply, handoff: false, usage: { inputTokens: 10, outputTokens: 4 }, toolCalls: [] };
  };
  const runner = Object.assign(fn, { calls: 0 });
  return runner;
}

function textUpdate(updateId: number, fromId: number, text: string): Record<string, unknown> {
  return {
    update_id: updateId,
    message: {
      message_id: updateId * 10,
      from: { id: fromId, first_name: "Nino" },
      chat: { id: fromId, type: "private" },
      text,
    },
  };
}

function track(connectionId: string, updateId: number): void {
  createdEventIds.push(`${connectionId}:${updateId}`);
}

async function balanceOf(tenantId: string): Promise<number> {
  const { eq } = drizzleOperators();
  const rows = await db.select({ b: tenants.creditBalance }).from(tenants).where(eq(tenants.id, tenantId));
  return rows[0]?.b ?? -1;
}

async function messageCount(tenantId: string, conversationId: string, role: string): Promise<number> {
  return withTenant(tenantId, async (tx) => {
    const rows = await tx.query.messages.findMany({
      columns: { id: true },
      where: (m, { and, eq }) => and(eq(m.conversationId, conversationId), eq(m.role, role)),
    });
    return rows.length;
  });
}

let seq = Math.floor(Math.random() * 1_000_000);

afterAll(async () => {
  const ops = drizzleOperators();
  if (createdEventIds.length > 0) {
    await getAppDb()
      .delete(webhookEvents)
      .where(ops.and(ops.eq(webhookEvents.provider, "telegram_channel"), ops.inArray(webhookEvents.eventId, createdEventIds)))
      .catch(() => {});
  }
  if (createdTenantIds.length > 0) {
    await db.delete(tenants).where(ops.inArray(tenants.id, createdTenantIds));
  }
  await closePools();
});

describe("handleCustomerTelegramWebhook", () => {
  it("verified inbound → agent runs → reply is sent, 1 credit charged, messages persisted", async () => {
    const tenantId = await makeTenant(5);
    const connectionId = await encryptedConnection(tenantId);
    const { adapter, sends } = spyAdapter();
    const runner = fakeRunner("Yes, we deliver to Batumi.");
    const updateId = ++seq;
    track(connectionId, updateId);

    const res = await handleCustomerTelegramWebhook(
      connectionId,
      JSON.stringify(textUpdate(updateId, 777, "do you deliver to Batumi?")),
      SECRET,
      { adapter, runAgent: runner },
    );

    expect(res.status).toBe(200);
    expect(runner.calls).toBe(1);
    expect(sends).toEqual([{ token: BOT_TOKEN, chatId: "777", text: "Yes, we deliver to Batumi." }]);
    expect(await balanceOf(tenantId)).toBe(4);

    // one conversation on the telegram channel, one user + one assistant message.
    const convo = await withTenant(tenantId, async (tx) =>
      tx.query.conversations.findFirst({
        columns: { id: true, channel: true },
        where: (c, { eq }) => eq(c.tenantId, tenantId),
      }),
    );
    expect(convo?.channel).toBe("telegram");
    expect(await messageCount(tenantId, convo!.id, "user")).toBe(1);
    expect(await messageCount(tenantId, convo!.id, "assistant")).toBe(1);
  });

  it("a dispatch failure (5xx) is logged AND routed through Sentry capture", async () => {
    vi.mocked(captureServerException).mockClear();
    const tenantId = await makeTenant(5);
    const connectionId = await encryptedConnection(tenantId);
    const { adapter, sends } = spyAdapter();
    const updateId = ++seq;
    track(connectionId, updateId);

    const res = await handleCustomerTelegramWebhook(
      connectionId,
      JSON.stringify(textUpdate(updateId, 555, "hi")),
      SECRET,
      {
        adapter,
        runAgent: fakeRunner(),
        // The injected dispatcher throws (the dispatcher's transient-failure
        // contract: it refunds, then rethrows) → the webhook answers 500.
        dispatch: async () => {
          throw new Error("dispatch boom");
        },
        releaseDedupe: async () => {},
      },
    );

    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: "processing_error" });
    expect(sends).toHaveLength(0);
    expect(vi.mocked(captureServerException)).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        tenantId,
        tags: expect.objectContaining({ source: "telegram_webhook", connection_id: connectionId }),
      }),
    );
  });

  it("rejects a secret_token mismatch with 401 and sends nothing", async () => {
    const tenantId = await makeTenant(5);
    const connectionId = await encryptedConnection(tenantId);
    const { adapter, sends } = spyAdapter();
    const runner = fakeRunner();
    const updateId = ++seq;

    const res = await handleCustomerTelegramWebhook(
      connectionId,
      JSON.stringify(textUpdate(updateId, 1, "hi")),
      "wrong-secret",
      { adapter, runAgent: runner },
    );

    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: "invalid_secret" });
    expect(runner.calls).toBe(0);
    expect(sends).toHaveLength(0);
    expect(await balanceOf(tenantId)).toBe(5); // untouched
  });

  it("returns 404 for an unknown connectionId", async () => {
    const { adapter, sends } = spyAdapter();
    const res = await handleCustomerTelegramWebhook(
      randomUUID(),
      JSON.stringify(textUpdate(++seq, 1, "hi")),
      SECRET,
      { adapter, runAgent: fakeRunner() },
    );
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "connection_not_found" });
    expect(sends).toHaveLength(0);
  });

  it("treats an at-least-once duplicate delivery as a no-op (one charge, one reply)", async () => {
    const tenantId = await makeTenant(5);
    const connectionId = await encryptedConnection(tenantId);
    const { adapter, sends } = spyAdapter();
    const runner = fakeRunner();
    const updateId = ++seq;
    track(connectionId, updateId);
    const body = JSON.stringify(textUpdate(updateId, 42, "hello"));

    const first = await handleCustomerTelegramWebhook(connectionId, body, SECRET, { adapter, runAgent: runner });
    const second = await handleCustomerTelegramWebhook(connectionId, body, SECRET, { adapter, runAgent: runner });

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(second.body).toEqual({ ok: true, duplicate: true });
    expect(runner.calls).toBe(1); // agent ran once
    expect(sends).toHaveLength(1); // reply sent once
    expect(await balanceOf(tenantId)).toBe(4); // charged once
  });

  it("credential decrypt path: an undecryptable connection is a clean 200 no-op", async () => {
    const tenantId = await makeTenant(5);
    // Store a non-encrypted string in the ciphertext column → decrypt fails.
    const connectionId = await insertConnection(tenantId, { credentials: "not-an-encrypted-blob" });
    const { adapter, sends } = spyAdapter();
    const runner = fakeRunner();

    const res = await handleCustomerTelegramWebhook(
      connectionId,
      JSON.stringify(textUpdate(++seq, 1, "hi")),
      SECRET,
      { adapter, runAgent: runner },
    );

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, ignored: "invalid_credentials" });
    expect(runner.calls).toBe(0);
    expect(sends).toHaveLength(0);
    expect(await balanceOf(tenantId)).toBe(5);
  });

  it("a disabled connection is a clean 200 no-op", async () => {
    const tenantId = await makeTenant(5);
    const credentials = encryptCredential({ botToken: BOT_TOKEN, secretToken: SECRET });
    const connectionId = await insertConnection(tenantId, { credentials, status: "disabled" });
    const { adapter, sends } = spyAdapter();

    const res = await handleCustomerTelegramWebhook(
      connectionId,
      JSON.stringify(textUpdate(++seq, 1, "hi")),
      SECRET,
      { adapter, runAgent: fakeRunner() },
    );
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, ignored: "disabled" });
    expect(sends).toHaveLength(0);
  });

  it("ignores a non-message update (no inbound to dispatch)", async () => {
    const tenantId = await makeTenant(5);
    const connectionId = await encryptedConnection(tenantId);
    const { adapter, sends } = spyAdapter();
    const runner = fakeRunner();
    const updateId = ++seq;
    track(connectionId, updateId);

    const res = await handleCustomerTelegramWebhook(
      connectionId,
      JSON.stringify({ update_id: updateId, edited_message: { message_id: 1, from: { id: 1 }, text: "edited" } }),
      SECRET,
      { adapter, runAgent: runner },
    );
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, ignored: "no_message" });
    expect(runner.calls).toBe(0);
    expect(sends).toHaveLength(0);
    expect(await balanceOf(tenantId)).toBe(5);
  });

  it("two-phase order over two Telegram updates: preview → 'yes' → PLACED (server-priced) → replay rejected", async () => {
    const tenantId = await makeTenant(5);
    const connectionId = await encryptedConnection(tenantId);
    const { adapter, sends } = spyAdapter();
    const product = await createProduct(tenantId, {
      name: "Batumi Tee",
      variants: [{ price: "12.00", stockStatus: "in_stock" }],
    });

    // A runner that drives the REAL order services: preview on the first update,
    // confirm on the next using the token the WEBHOOK → dispatcher threaded back
    // in as input.pendingOrder. Without that threading the "yes" update cannot
    // reach confirmOrder and the order silently never places (the fixed bug).
    let confirmResult: ConfirmOrderResult | undefined;
    let mintedToken: string | undefined;
    let convoId: string | undefined;
    const orderRunner: ChannelAgentRunner = async (input: ChannelAgentRunInput) => {
      convoId = input.conversation.id;
      if (input.pendingOrder) {
        confirmResult = await confirmOrder(input.tenant.id, input.conversation.id, input.pendingOrder.token);
        return { text: "Placed — thank you!", handoff: false, usage: { inputTokens: 1, outputTokens: 1 }, toolCalls: [] };
      }
      const preview = await previewOrder(input.tenant.id, input.conversation.id, {
        items: [{ productId: product.id, qty: 2 }],
        contact: { name: "Nino", address: "1 Rustaveli" },
      });
      if (!preview.ok) throw new Error("preview failed");
      mintedToken = preview.confirmationToken;
      return {
        text: `That's ${preview.total} ${preview.currency}. Confirm?`,
        handoff: false,
        usage: { inputTokens: 1, outputTokens: 1 },
        toolCalls: [],
        pendingOrder: {
          token: preview.confirmationToken,
          summary: `2× Batumi Tee = ${preview.total} ${preview.currency}`,
          expiresAt: Math.floor(Date.now() / 1000) + 900,
        },
      };
    };

    const fromId = 909;
    const previewUpdate = ++seq;
    track(connectionId, previewUpdate);
    const yesUpdate = ++seq;
    track(connectionId, yesUpdate);

    // Update 1: the customer asks to order → preview minted + persisted.
    const first = await handleCustomerTelegramWebhook(
      connectionId,
      JSON.stringify(textUpdate(previewUpdate, fromId, "I'll take 2 tees")),
      SECRET,
      { adapter, runAgent: orderRunner },
    );
    expect(first.status).toBe(200);

    // Update 2: the customer says "yes" → threaded token → order PLACED.
    const second = await handleCustomerTelegramWebhook(
      connectionId,
      JSON.stringify(textUpdate(yesUpdate, fromId, "yes")),
      SECRET,
      { adapter, runAgent: orderRunner },
    );
    expect(second.status).toBe(200);

    // Server-priced: 2 × 12.00 = 24.00, computed from product_variants.
    expect(confirmResult?.ok).toBe(true);
    if (confirmResult?.ok) expect(confirmResult.total).toBe("24.00");
    const orderRows = await withTenant(tenantId, async (tx) => {
      const { eq } = drizzleOperators(tx);
      return tx.select().from(orders).where(eq(orders.tenantId, tenantId));
    });
    expect(orderRows).toHaveLength(1);
    expect(orderRows[0]!.total).toBe("24.00");

    // Two replies sent (preview + placed), two credits charged.
    expect(sends).toHaveLength(2);
    expect(await balanceOf(tenantId)).toBe(3);

    // Replay the SAME token → single-use consume rejects it (no duplicate order).
    const replay = await confirmOrder(tenantId, convoId!, mintedToken!);
    expect(replay).toEqual({ ok: false, reason: "already_used" });
  });

  it("captures a group the bot was added to (my_chat_member) for the connection's tenant", async () => {
    const tenantId = await makeTenant(5);
    const connectionId = await encryptedConnection(tenantId);
    const { adapter, sends } = spyAdapter();
    const runner = fakeRunner();
    const updateId = ++seq;
    track(connectionId, updateId);
    const groupChatId = `-100${Math.floor(Math.random() * 1_000_000)}`;

    const res = await handleCustomerTelegramWebhook(
      connectionId,
      JSON.stringify({
        update_id: updateId,
        my_chat_member: {
          chat: { id: Number(groupChatId), type: "supergroup", title: "Acme Support" },
          from: { id: 12345, is_bot: false },
          old_chat_member: { status: "left" },
          new_chat_member: { status: "administrator" },
        },
      }),
      SECRET,
      { adapter, runAgent: runner },
    );

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, captured: true });
    expect(runner.calls).toBe(0); // the agent never runs for a membership update
    expect(sends).toHaveLength(0);

    // a telegram_groups row now exists for THIS tenant + chat.
    const group = await withTenant(tenantId, async (tx) =>
      tx.query.telegramGroups.findFirst({
        columns: { title: true },
        where: (g, { and, eq }) => and(eq(g.tenantId, tenantId), eq(g.chatId, groupChatId)),
      }),
    );
    expect(group?.title).toBe("Acme Support");
  });

  it("operator reply in a group topic → relayed to the customer + AI paused, agent not run", async () => {
    const tenantId = await makeTenant(5);
    const connectionId = await encryptedConnection(tenantId);
    const { adapter, sends } = spyAdapter();
    const runner = fakeRunner();

    // (1) a private customer DM first, so the conversation + end_user exist.
    const first = ++seq;
    track(connectionId, first);
    await handleCustomerTelegramWebhook(
      connectionId,
      JSON.stringify(textUpdate(first, 777, "hi")),
      SECRET,
      { adapter, runAgent: runner },
    );
    expect(runner.calls).toBe(1);
    const convo = await withTenant(tenantId, async (tx) =>
      tx.query.conversations.findFirst({
        columns: { id: true },
        where: (c, { eq }) => eq(c.tenantId, tenantId),
      }),
    );
    const conversationId = convo!.id;

    // (2) an operator posts in the conversation's topic. A FAKE resolver maps the
    // (group, topic) back to the conversation (no real group/topic seeding).
    const opUpdate = ++seq;
    track(connectionId, opUpdate);
    const res = await handleCustomerTelegramWebhook(
      connectionId,
      JSON.stringify({
        update_id: opUpdate,
        message: {
          message_id: opUpdate * 10,
          from: { id: 55, is_bot: false, first_name: "Agent" },
          chat: { id: -100777, type: "supergroup", title: "Support" },
          message_thread_id: 4242,
          text: "We can ship today.",
        },
      }),
      SECRET,
      {
        adapter,
        runAgent: runner,
        resolveConversationByTopic: async () => conversationId,
      },
    );

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, operator: "relayed", conversationId });
    // agent did NOT run again for the operator update.
    expect(runner.calls).toBe(1);
    // the operator's text was relayed to the CUSTOMER (chat id 777).
    expect(sends).toContainEqual({ token: BOT_TOKEN, chatId: "777", text: "We can ship today." });
    // the AI is now paused (human takeover).
    const status = await withTenant(tenantId, async (tx) => {
      const c = await tx.query.conversations.findFirst({
        columns: { status: true },
        where: (x, { eq }) => eq(x.id, conversationId),
      });
      return c?.status;
    });
    expect(status).toBe("human");
  });

  it("a supergroup message is LEARNED (captured) but never runs the agent", async () => {
    const tenantId = await makeTenant(5);
    const connectionId = await encryptedConnection(tenantId);
    const { adapter, sends } = spyAdapter();
    const runner = fakeRunner("Sure!");
    const updateId = ++seq;
    track(connectionId, updateId);

    // No fake resolver → resolveConversationByTopic finds nothing → not an
    // operator reply. But it's a NON-PRIVATE (supergroup) message: the bot is a
    // topic-admin and sees all group chatter, so this must NOT reach the agent —
    // dispatching it would open a bogus conversation keyed to the sender and burn
    // a credit. It is dropped as non_private_chat.
    const res = await handleCustomerTelegramWebhook(
      connectionId,
      JSON.stringify({
        update_id: updateId,
        message: {
          message_id: updateId * 10,
          from: { id: 4321, is_bot: false, first_name: "Someone" },
          chat: { id: -100555, type: "supergroup", title: "Chatter" },
          message_thread_id: 9,
          text: "random group chatter",
        },
      }),
      SECRET,
      { adapter, runAgent: runner },
    );

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, ignored: "non_private_chat" });
    expect(runner.calls).toBe(0); // the agent never runs for group chatter
    expect(sends).toHaveLength(0); // and no stray DM to the sender

    // …but the group is LEARNED from the message — no my_chat_member needed — so
    // it shows under "Detect groups".
    const group = await withTenant(tenantId, async (tx) =>
      tx.query.telegramGroups.findFirst({
        columns: { title: true },
        where: (g, { and, eq }) => and(eq(g.tenantId, tenantId), eq(g.chatId, "-100555")),
      }),
    );
    expect(group?.title).toBe("Chatter");
  });

  it("ask_team turn → posts the question to the Helpcenter, sends the customer NOTHING, charges no credit", async () => {
    const tenantId = await makeTenant(5);
    const connectionId = await encryptedConnection(tenantId);
    const { adapter, sends } = spyAdapter();
    // A runner that escalated instead of replying (the real runner maps run.askTeam
    // through the same way): empty text + askTeam set. Real dispatch → refund path.
    const askRunner: ChannelAgentRunner = async () => ({
      text: "",
      handoff: false,
      usage: { inputTokens: 3, outputTokens: 0 },
      toolCalls: [],
      askTeam: { question: "Do you ship to Mars?" },
    });
    const posted: Array<{ tenantId: string; conversationId: string; opts: { customerQuestion: string; askText: string } }> = [];
    const updateId = ++seq;
    track(connectionId, updateId);

    const res = await handleCustomerTelegramWebhook(
      connectionId,
      JSON.stringify(textUpdate(updateId, 777, "can you ask the team if you ship to Mars?")),
      SECRET,
      {
        adapter,
        runAgent: askRunner,
        pendingHelpRequestFor: async () => false,
        postHelpQuestion: async (tid, cid, opts) => {
          posted.push({ tenantId: tid, conversationId: cid, opts });
          return { requestId: "req-1", groupChatId: "-100999", topicId: 7, messageId: 9001 };
        },
      },
    );

    expect(res.status).toBe(200);
    // The agent's question was posted to the team, carrying the customer's message + the ask.
    expect(posted).toHaveLength(1);
    expect(posted[0]!.tenantId).toBe(tenantId);
    expect(posted[0]!.opts).toEqual({
      customerQuestion: "can you ask the team if you ship to Mars?",
      askText: "Do you ship to Mars?",
    });
    // The customer heard NOTHING this turn, and no credit was spent (reserve→refund).
    expect(sends).toHaveLength(0);
    expect(await balanceOf(tenantId)).toBe(5);
    // The inbound was persisted; no (empty) assistant message was written.
    const convo = await withTenant(tenantId, async (tx) =>
      tx.query.conversations.findFirst({ columns: { id: true }, where: (c, { eq }) => eq(c.tenantId, tenantId) }),
    );
    expect(posted[0]!.conversationId).toBe(convo!.id);
    expect(await messageCount(tenantId, convo!.id, "user")).toBe(1);
    expect(await messageCount(tenantId, convo!.id, "assistant")).toBe(0);
  });

  it("Helpcenter reply → resolves the pending request → rephrases → sends to the customer + charges 1 credit", async () => {
    const tenantId = await makeTenant(5);
    const connectionId = await encryptedConnection(tenantId);
    const { adapter, sends } = spyAdapter();
    const runner = fakeRunner("Hi! How can I help?");

    // (1) a private customer DM first, so the conversation + end_user exist (and it
    // charges the DM's own reply: 5 → 4).
    const dm = ++seq;
    track(connectionId, dm);
    await handleCustomerTelegramWebhook(
      connectionId,
      JSON.stringify(textUpdate(dm, 777, "do you ship to Batumi?")),
      SECRET,
      { adapter, runAgent: runner },
    );
    const convo = await withTenant(tenantId, async (tx) =>
      tx.query.conversations.findFirst({ columns: { id: true }, where: (c, { eq }) => eq(c.tenantId, tenantId) }),
    );
    const conversationId = convo!.id;
    expect(await balanceOf(tenantId)).toBe(4);

    // (2) a teammate replies to the agent's question inside the Helpcenter topic. A
    // FAKE resolveHelpReply maps (group, replied-to msg id) → this pending request;
    // a FAKE rephrase asserts it receives the raw team answer as the ONLY fact.
    const replyUpdate = ++seq;
    track(connectionId, replyUpdate);
    const rephraseCalls: Array<{ question: string; answer: string }> = [];
    const res = await handleCustomerTelegramWebhook(
      connectionId,
      JSON.stringify({
        update_id: replyUpdate,
        message: {
          message_id: replyUpdate * 10,
          from: { id: 55, is_bot: false, first_name: "Teammate" },
          chat: { id: -100999, type: "supergroup", title: "Support" },
          message_thread_id: 700,
          reply_to_message: { message_id: 9001 },
          text: "Yes, 2-3 business days to Batumi.",
        },
      }),
      SECRET,
      {
        adapter,
        runAgent: runner,
        resolveHelpReply: async () => ({ requestId: "req-1", conversationId, question: "Do we ship to Batumi?" }),
        rephrase: async ({ question, answer }) => {
          rephraseCalls.push({ question, answer });
          return "Absolutely — we ship to Batumi in 2-3 business days!";
        },
      },
    );

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, help: "relayed", conversationId });
    // The rephrase call saw the agent's question + the raw team answer (the only fact).
    expect(rephraseCalls).toEqual([
      { question: "Do we ship to Batumi?", answer: "Yes, 2-3 business days to Batumi." },
    ]);
    // The rephrased reply was delivered to the customer (chat 777) as the bot.
    expect(sends).toContainEqual({
      token: BOT_TOKEN,
      chatId: "777",
      text: "Absolutely — we ship to Batumi in 2-3 business days!",
    });
    // The agent never ran for the reply (not a customer turn).
    expect(runner.calls).toBe(1);
    // One credit charged for the delivered reply (4 → 3), and it is persisted.
    expect(await balanceOf(tenantId)).toBe(3);
    const assistantMsgs = await withTenant(tenantId, async (tx) =>
      tx.query.messages.findMany({
        columns: { content: true },
        where: (m, { and, eq }) => and(eq(m.conversationId, conversationId), eq(m.role, "assistant")),
      }),
    );
    expect(assistantMsgs.map((m) => m.content)).toContain(
      "Absolutely — we ship to Batumi in 2-3 business days!",
    );
  });

  it("a threaded supergroup reply with NO matching pending request falls through (dropped, nothing sent)", async () => {
    const tenantId = await makeTenant(5);
    const connectionId = await encryptedConnection(tenantId);
    const { adapter, sends } = spyAdapter();
    const runner = fakeRunner();
    const updateId = ++seq;
    track(connectionId, updateId);

    const res = await handleCustomerTelegramWebhook(
      connectionId,
      JSON.stringify({
        update_id: updateId,
        message: {
          message_id: updateId * 10,
          from: { id: 55, is_bot: false, first_name: "Teammate" },
          chat: { id: -100888, type: "supergroup", title: "Support" },
          message_thread_id: 700,
          reply_to_message: { message_id: 424242 },
          text: "unrelated topic reply",
        },
      }),
      SECRET,
      { adapter, runAgent: runner, resolveHelpReply: async () => null },
    );

    // No pending help request matched → falls through to the non_private_chat drop.
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, ignored: "non_private_chat" });
    expect(runner.calls).toBe(0);
    expect(sends).toHaveLength(0);
    expect(await balanceOf(tenantId)).toBe(5);
  });
});
