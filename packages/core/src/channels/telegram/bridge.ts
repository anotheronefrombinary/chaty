/**
 * Telegram two-way topic BRIDGE (SPEC §11.1 extension) — the reusable, DB-touching
 * logic behind the customer-bot webhook's group features, factored out of the web
 * route so it is unit-testable with a fake TelegramBotClient + seeded rows.
 *
 * Three behaviors, all ADDITIVE and best-effort (a Telegram/topic failure never
 * changes the customer reply nor the HTTP result the webhook returns):
 *
 *   (A) GROUP CAPTURE — the bot is added to a group/supergroup (my_chat_member):
 *       detectBotAddedToGroup mirrors the platform bot's add-detection, and the
 *       caller captures the chat as a capacity-pool candidate for THIS
 *       connection's tenant (captureGroup) — no adder-linking, the connection
 *       already names the tenant.
 *
 *   (B) OPERATOR REPLY — a human replies inside a conversation's forum topic. The
 *       reverse (group, topic) lookup finds the conversation; "/resume" hands the
 *       thread back to the AI, otherwise the operator's text is relayed to the
 *       customer as the bot and the AI is PAUSED (status='human', §11.4) so the
 *       dispatcher stops answering — the same human-takeover the inbox UI writes.
 *
 *   (C) MIRROR — after a normal private-chat turn, the customer line (and, when
 *       the agent replied, its answer) are echoed into the conversation's topic so
 *       the team watches the thread live. Only fires when the tenant has an
 *       eligible pool group (allocateTopic → null → skip).
 *
 * Iron rule 2: every DB unit opens its own withTenant. The Telegram transport is
 * INJECTED (TelegramBotClient / ChannelAdapter) — this module never decrypts a
 * token or logs one.
 */
import { conversations, endUsers, messages, withTenant } from "@chaty/db";
import { bumpConversationLastMessage } from "../../conversations/last-message";
import { drizzleOperators } from "../../products/operators";
import type { ChannelAdapter, ChannelConnection, ChannelPlatform } from "../types";
import type { TelegramBotClient } from "./client";
import { allocateTopic, resolveConversationByTopic } from "./inbox";

// ---------------------------------------------------------------------------
// Inbound wire shapes (only the fields these detectors read)
// ---------------------------------------------------------------------------

interface RawUser {
  id?: number;
  is_bot?: boolean;
}
interface RawChat {
  id?: number | string;
  type?: string;
  title?: string;
}
interface RawChatMember {
  status?: string;
}
interface RawMyChatMember {
  chat?: RawChat;
  new_chat_member?: RawChatMember;
  old_chat_member?: RawChatMember;
}
interface RawMessage {
  from?: RawUser;
  chat?: RawChat;
  message_thread_id?: number;
  text?: string;
  caption?: string;
}
interface RawUpdate {
  my_chat_member?: RawMyChatMember;
  message?: RawMessage;
}

/** The statuses that mean the bot is a member of the chat (mirrors the platform bot). */
const JOINED = new Set(["member", "administrator", "creator"]);

/** The command an operator posts in a topic to hand the thread back to the AI. */
const RESUME_COMMAND = "/resume";

// ---------------------------------------------------------------------------
// (A) group-add detection
// ---------------------------------------------------------------------------

export interface BotAddedToGroup {
  chatId: string;
  title: string | null;
}

/**
 * Add-detection for a my_chat_member update: the bot's status transitioned INTO
 * {member,administrator,creator} from a non-joined status, in a group/supergroup.
 * Returns the chat id + title, or null when the update is not a group add.
 * Mirrors the platform webhook's handleGroupMembership add-detection.
 */
export function detectBotAddedToGroup(update: unknown): BotAddedToGroup | null {
  if (!update || typeof update !== "object") return null;
  const cm = (update as RawUpdate).my_chat_member;
  if (!cm || !cm.chat) return null;
  if (cm.chat.type !== "group" && cm.chat.type !== "supergroup") return null;
  const added =
    JOINED.has(cm.new_chat_member?.status ?? "") && !JOINED.has(cm.old_chat_member?.status ?? "left");
  if (!added) return null;
  if (cm.chat.id === undefined || cm.chat.id === null) return null;
  return { chatId: String(cm.chat.id), title: cm.chat.title ?? null };
}

// ---------------------------------------------------------------------------
// (B) operator-reply detection
// ---------------------------------------------------------------------------

export interface OperatorTopicMessage {
  groupChatId: string;
  topicId: number;
  /** message text/caption, or "" when the operator sent neither. */
  text: string;
}

/**
 * Parse an operator's in-topic message out of a raw update: a SUPERGROUP message
 * carrying a message_thread_id, sent by a human (not the bot itself). Returns the
 * topic ref + text, or null when the update is not one.
 */
export function parseOperatorTopicMessage(update: unknown): OperatorTopicMessage | null {
  if (!update || typeof update !== "object") return null;
  const msg = (update as RawUpdate).message;
  if (!msg || !msg.chat) return null;
  if (msg.chat.type !== "supergroup") return null;
  if (typeof msg.message_thread_id !== "number") return null;
  if (msg.from?.is_bot === true) return null;
  if (msg.chat.id === undefined || msg.chat.id === null) return null;
  const text =
    typeof msg.text === "string" ? msg.text : typeof msg.caption === "string" ? msg.caption : "";
  return { groupChatId: String(msg.chat.id), topicId: msg.message_thread_id, text };
}

/** True for a private-chat customer message (the only kind behavior (C) mirrors). */
export function isPrivateCustomerUpdate(update: unknown): boolean {
  if (!update || typeof update !== "object") return false;
  return (update as RawUpdate).message?.chat?.type === "private";
}

// ---------------------------------------------------------------------------
// DB helpers (each opens its own withTenant)
// ---------------------------------------------------------------------------

/**
 * The customer's stable per-channel id + display name for a conversation, or null
 * when the conversation has no channel end_user. The end_user's anon_id is
 * `${platform}:${externalUserId}` (channelAnonId); we strip the prefix back to the
 * platform id so the adapter can send the reply to the right chat.
 */
export async function resolveConversationCustomer(
  tenantId: string,
  conversationId: string,
  platform: ChannelPlatform = "telegram",
): Promise<{ externalUserId: string; name: string | null } | null> {
  return withTenant(tenantId, async (tx) => {
    const { and, eq } = drizzleOperators();
    const rows = await tx
      .select({ anonId: endUsers.anonId, name: endUsers.name })
      .from(conversations)
      .innerJoin(endUsers, eq(conversations.endUserId, endUsers.id))
      .where(and(eq(conversations.id, conversationId), eq(conversations.tenantId, tenantId)))
      .limit(1);
    const row = rows[0];
    if (!row) return null;
    const prefix = `${platform}:`;
    if (!row.anonId.startsWith(prefix)) return null;
    const externalUserId = row.anonId.slice(prefix.length);
    if (externalUserId === "") return null;
    return { externalUserId, name: row.name ?? null };
  });
}

/** Pause the AI on a conversation (status='human' — the §11.4 human-takeover the dispatcher skips on). */
export async function pauseConversationForHandoff(
  tenantId: string,
  conversationId: string,
): Promise<void> {
  await withTenant(tenantId, async (tx) => {
    const { and, eq } = drizzleOperators();
    await tx
      .update(conversations)
      .set({ status: "human" })
      .where(and(eq(conversations.id, conversationId), eq(conversations.tenantId, tenantId)));
  });
}

/** Resume the AI on a conversation (status='ai', clear the assignment). */
export async function resumeConversationAi(
  tenantId: string,
  conversationId: string,
): Promise<void> {
  await withTenant(tenantId, async (tx) => {
    const { and, eq } = drizzleOperators();
    await tx
      .update(conversations)
      .set({ status: "ai", assignedUserId: null })
      .where(and(eq(conversations.id, conversationId), eq(conversations.tenantId, tenantId)));
  });
}

/**
 * Persist an operator's relayed message as an assistant-role row (0 credits, no
 * ledger) so the transcript — and the agent's history once resumed — stays
 * coherent. Mirrors the inbox's replyToConversation. Empty text is a no-op.
 */
export async function recordOperatorMessage(
  tenantId: string,
  conversationId: string,
  text: string,
): Promise<void> {
  if (text === "") return;
  await withTenant(tenantId, async (tx) => {
    await tx.insert(messages).values({ tenantId, conversationId, role: "assistant", content: text });
    await bumpConversationLastMessage(tx, tenantId, conversationId);
  });
}

// ---------------------------------------------------------------------------
// (B) operator-reply orchestration
// ---------------------------------------------------------------------------

export interface OperatorReplyContext {
  tenantId: string;
  connection: ChannelConnection;
  /** The channel adapter — used to relay the operator's text to the customer. */
  adapter: ChannelAdapter;
  /**
   * A per-connection Bot API client (from the decrypted token) for topic sends
   * (the "/resume" confirmation). Null → the confirmation is skipped.
   */
  botClient: TelegramBotClient | null;
}

export interface OperatorReplyDeps {
  /** Reverse (group, topic) → conversation lookup (default: resolveConversationByTopic). */
  resolveConversationByTopic?: (
    tenantId: string,
    groupChatId: string,
    topicId: number,
  ) => Promise<string | null>;
}

export type OperatorReplyResult =
  | { handled: false }
  | { handled: true; action: "resumed" | "relayed"; conversationId: string };

/**
 * Behavior (B): if `update` is an operator message inside a conversation's forum
 * topic, route it — "/resume" hands back to the AI, otherwise relay to the
 * customer + pause the AI. Returns { handled:false } when the update is not an
 * operator-in-topic message OR the topic isn't bound to a conversation (the
 * caller then falls through to normal customer handling). Best-effort: every
 * Telegram call is individually guarded so a send failure never throws.
 */
export async function handleOperatorReply(
  update: unknown,
  ctx: OperatorReplyContext,
  deps: OperatorReplyDeps = {},
): Promise<OperatorReplyResult> {
  const op = parseOperatorTopicMessage(update);
  if (!op) return { handled: false };

  const resolve = deps.resolveConversationByTopic ?? resolveConversationByTopic;
  const conversationId = await resolve(ctx.tenantId, op.groupChatId, op.topicId);
  if (!conversationId) return { handled: false }; // unrelated group message → fall through

  // "/resume" → hand the thread back to the AI + confirm in the topic.
  if (op.text.trim() === RESUME_COMMAND) {
    await resumeConversationAi(ctx.tenantId, conversationId);
    if (ctx.botClient) {
      await ctx.botClient
        .sendMessage(op.groupChatId, "✅ AI resumed for this conversation.", {
          messageThreadId: op.topicId,
        })
        .catch(() => {});
    }
    return { handled: true, action: "resumed", conversationId };
  }

  // Relay the operator's text to the customer as the bot, then PAUSE the AI.
  const customer = await resolveConversationCustomer(ctx.tenantId, conversationId);
  if (customer && op.text !== "") {
    await ctx.adapter.sendMessage(ctx.connection, customer.externalUserId, op.text).catch(() => {});
  }
  await pauseConversationForHandoff(ctx.tenantId, conversationId);
  await recordOperatorMessage(ctx.tenantId, conversationId, op.text).catch(() => {});
  return { handled: true, action: "relayed", conversationId };
}

// ---------------------------------------------------------------------------
// (C) mirror orchestration
// ---------------------------------------------------------------------------

/** A readable topic label for a conversation: the customer's name, else a short id. */
export function customerTopicLabel(name: string | null | undefined, conversationId: string): string {
  const trimmed = typeof name === "string" ? name.trim() : "";
  return trimmed !== "" ? trimmed : `Customer ${conversationId.slice(0, 8)}`;
}

export interface MirrorContext {
  tenantId: string;
  botClient: TelegramBotClient;
}

/**
 * Behavior (C): mirror a private-chat turn into the conversation's forum topic.
 * Allocates the topic on first use; posts the customer line (👤) and, when the
 * agent replied, its answer (🤖). Returns false (no-op) when the tenant has no
 * eligible pool group — the additive guarantee that a tenant without pool groups
 * behaves exactly as before. Topic sends are individually guarded.
 */
export async function mirrorInboundToTopic(
  ctx: MirrorContext,
  conversationId: string,
  content: { label: string; customerText: string; agentText?: string },
): Promise<boolean> {
  const topic = await allocateTopic(ctx.tenantId, conversationId, ctx.botClient, { name: content.label });
  if (!topic) return false;
  if (content.customerText !== "") {
    await ctx.botClient
      .sendMessage(topic.groupChatId, `👤 ${content.customerText}`, { messageThreadId: topic.topicId })
      .catch(() => {});
  }
  if (content.agentText !== undefined && content.agentText !== "") {
    await ctx.botClient
      .sendMessage(topic.groupChatId, `🤖 ${content.agentText}`, { messageThreadId: topic.topicId })
      .catch(() => {});
  }
  return true;
}

// ---------------------------------------------------------------------------
// Shared helper
// ---------------------------------------------------------------------------

/** The decrypted bot token from a resolved connection's credentials, or null. Never logged. */
export function connectionBotToken(connection: ChannelConnection): string | null {
  const t = (connection.credentials as { botToken?: unknown }).botToken;
  return typeof t === "string" && t !== "" ? t : null;
}
