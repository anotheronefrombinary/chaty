/**
 * Per-connection Telegram Bot API client (SPEC §11.1 customer bots).
 *
 * Unlike the ONE platform bot (packages/core/src/notify/telegram.ts, which reads
 * TELEGRAM_BOT_TOKEN from env), a customer bot's token is PER CONNECTION: each
 * tenant creates its own bot via BotFather and pastes the token, which we store
 * ENCRYPTED (§14.6) and decrypt per delivery. So this client is constructed with
 * an explicit token (the DECRYPTED value from channel_connections.credentials),
 * never from env, and the HTTP transport is INJECTABLE (`FetchLike`) so the whole
 * adapter is unit-testable with a fake — no live token, no network.
 *
 * Covers the Bot API methods the customer-bot flow needs:
 *   - getMe          → validate a pasted token + read the bot @username (connect)
 *   - setWebhook     → point the bot at /webhooks/telegram/<connectionId> with a
 *                      per-connection secret_token (connect)
 *   - deleteWebhook  → detach on disconnect
 *   - sendMessage    → deliver the agent's reply back to the customer (webhook);
 *                      optionally into a specific forum topic (message_thread_id)
 *   - getChat        → read chat metadata (is_forum/title/type) to qualify a group
 *   - getChatMember  → check the bot's status + can_manage_topics in a group
 *   - createForumTopic → open a per-conversation topic in a forum supergroup
 *   - pinChatMessage → pin a header message (e.g. the orders topic)
 *
 * Best-effort like the platform client: a delivery failure resolves to
 * `{ ok:false, error }`, it never throws — a Telegram hiccup must not crash the
 * webhook. This module NEVER logs the token.
 */
import type { FetchLike } from "../../notify/telegram";

// ---------------------------------------------------------------------------
// Result shapes (only the fields we read)
// ---------------------------------------------------------------------------

export interface TelegramGetMeResult {
  ok: boolean;
  /** the bot's numeric id, when the call succeeded */
  id?: number;
  /** the bot @username (no leading @), stamped as the connection's external_ref */
  username?: string;
  error?: string;
}

export interface TelegramSimpleResult {
  ok: boolean;
  error?: string;
}

export interface TelegramSendResult {
  ok: boolean;
  /** message_id of the sent message, when Telegram returned one */
  messageId?: number;
  error?: string;
}

export interface TelegramGetChatResult {
  ok: boolean;
  /** true when the chat is a forum (supergroup with topics enabled) */
  isForum?: boolean;
  title?: string;
  /** "private" | "group" | "supergroup" | "channel" */
  type?: string;
  error?: string;
}

export interface TelegramChatMemberResult {
  ok: boolean;
  /** "creator" | "administrator" | "member" | ... */
  status?: string;
  /** admin right required to create/close forum topics */
  canManageTopics?: boolean;
  error?: string;
}

export interface TelegramCreateForumTopicResult {
  ok: boolean;
  /** message_thread_id of the created topic */
  threadId?: number;
  error?: string;
}

export interface SetWebhookParams {
  /** HTTPS URL Telegram will POST updates to. */
  url: string;
  /** secret_token echoed back in X-Telegram-Bot-Api-Secret-Token (1-256, [A-Za-z0-9_-]). */
  secretToken: string;
  /** update types to receive; defaults to ["message"] (a support bot only needs messages). */
  allowedUpdates?: string[];
  /** drop the queue of updates piled up while the webhook was unset. */
  dropPendingUpdates?: boolean;
}

/**
 * The per-connection Bot API port. The adapter depends on this interface, so a
 * test injects a fake with recorded calls instead of a live bot.
 */
export interface TelegramBotClient {
  getMe(): Promise<TelegramGetMeResult>;
  setWebhook(params: SetWebhookParams): Promise<TelegramSimpleResult>;
  deleteWebhook(dropPendingUpdates?: boolean): Promise<TelegramSimpleResult>;
  sendMessage(
    chatId: number | string,
    text: string,
    opts?: { messageThreadId?: number },
  ): Promise<TelegramSendResult>;
  /** read chat metadata (is_forum / title / type) — used to qualify a group for the pool. */
  getChat(chatId: number | string): Promise<TelegramGetChatResult>;
  /** read a member's status + can_manage_topics (is the bot an admin that can manage topics?). */
  getChatMember(chatId: number | string, userId: number): Promise<TelegramChatMemberResult>;
  /** open a new forum topic in a forum-enabled supergroup. */
  createForumTopic(chatId: number | string, name: string): Promise<TelegramCreateForumTopicResult>;
  /** pin a message (e.g. the orders topic header). */
  pinChatMessage(
    chatId: number | string,
    messageId: number,
    opts?: { disableNotification?: boolean },
  ): Promise<TelegramSimpleResult>;
}

/** A factory the adapter/connect flow use to build a client from a decrypted token. */
export type TelegramBotClientFactory = (token: string) => TelegramBotClient;

// ---------------------------------------------------------------------------
// HttpTelegramBotClient — the real transport (per-connection token)
// ---------------------------------------------------------------------------

export interface HttpTelegramBotClientOptions {
  token: string;
  /** default https://api.telegram.org */
  baseUrl?: string;
  /** injected for tests; defaults to global fetch. */
  fetchImpl?: FetchLike;
}

export class HttpTelegramBotClient implements TelegramBotClient {
  private readonly token: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;

  constructor(opts: HttpTelegramBotClientOptions) {
    this.token = opts.token;
    this.baseUrl = (opts.baseUrl ?? "https://api.telegram.org").replace(/\/+$/, "");
    this.fetchImpl = opts.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
  }

  private async call(
    method: string,
    body: Record<string, unknown>,
  ): Promise<{ ok: boolean; result?: unknown; error?: string }> {
    // The token lives in the URL path (Bot API convention). It is NEVER logged.
    const url = `${this.baseUrl}/bot${this.token}/${method}`;
    try {
      const res = await this.fetchImpl(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const raw = await res.text();
      let parsed: { ok?: boolean; result?: unknown; description?: string } = {};
      try {
        parsed = raw ? (JSON.parse(raw) as typeof parsed) : {};
      } catch {
        /* non-JSON body */
      }
      if (!res.ok || parsed.ok !== true) {
        return { ok: false, error: parsed.description ?? `HTTP ${res.status}` };
      }
      return { ok: true, result: parsed.result };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async getMe(): Promise<TelegramGetMeResult> {
    const r = await this.call("getMe", {});
    if (!r.ok) return { ok: false, ...(r.error ? { error: r.error } : {}) };
    const me = (r.result ?? {}) as { id?: number; username?: string };
    return {
      ok: true,
      ...(typeof me.id === "number" ? { id: me.id } : {}),
      ...(typeof me.username === "string" ? { username: me.username } : {}),
    };
  }

  async setWebhook(params: SetWebhookParams): Promise<TelegramSimpleResult> {
    const r = await this.call("setWebhook", {
      url: params.url,
      secret_token: params.secretToken,
      allowed_updates: params.allowedUpdates ?? ["message"],
      ...(params.dropPendingUpdates ? { drop_pending_updates: true } : {}),
    });
    return { ok: r.ok, ...(r.error ? { error: r.error } : {}) };
  }

  async deleteWebhook(dropPendingUpdates = false): Promise<TelegramSimpleResult> {
    const r = await this.call("deleteWebhook", {
      ...(dropPendingUpdates ? { drop_pending_updates: true } : {}),
    });
    return { ok: r.ok, ...(r.error ? { error: r.error } : {}) };
  }

  async sendMessage(
    chatId: number | string,
    text: string,
    opts?: { messageThreadId?: number },
  ): Promise<TelegramSendResult> {
    const r = await this.call("sendMessage", {
      chat_id: chatId,
      text,
      ...(typeof opts?.messageThreadId === "number" ? { message_thread_id: opts.messageThreadId } : {}),
      link_preview_options: { is_disabled: true },
    });
    if (!r.ok) return { ok: false, ...(r.error ? { error: r.error } : {}) };
    const msg = (r.result ?? {}) as { message_id?: number };
    return { ok: true, ...(typeof msg.message_id === "number" ? { messageId: msg.message_id } : {}) };
  }

  async getChat(chatId: number | string): Promise<TelegramGetChatResult> {
    const r = await this.call("getChat", { chat_id: chatId });
    if (!r.ok) return { ok: false, ...(r.error ? { error: r.error } : {}) };
    const chat = (r.result ?? {}) as { is_forum?: boolean; title?: string; type?: string };
    return {
      ok: true,
      ...(typeof chat.is_forum === "boolean" ? { isForum: chat.is_forum } : {}),
      ...(typeof chat.title === "string" ? { title: chat.title } : {}),
      ...(typeof chat.type === "string" ? { type: chat.type } : {}),
    };
  }

  async getChatMember(chatId: number | string, userId: number): Promise<TelegramChatMemberResult> {
    const r = await this.call("getChatMember", { chat_id: chatId, user_id: userId });
    if (!r.ok) return { ok: false, ...(r.error ? { error: r.error } : {}) };
    const member = (r.result ?? {}) as { status?: string; can_manage_topics?: boolean };
    return {
      ok: true,
      ...(typeof member.status === "string" ? { status: member.status } : {}),
      ...(typeof member.can_manage_topics === "boolean" ? { canManageTopics: member.can_manage_topics } : {}),
    };
  }

  async createForumTopic(chatId: number | string, name: string): Promise<TelegramCreateForumTopicResult> {
    const r = await this.call("createForumTopic", { chat_id: chatId, name });
    if (!r.ok) return { ok: false, ...(r.error ? { error: r.error } : {}) };
    const topic = (r.result ?? {}) as { message_thread_id?: number };
    return { ok: true, ...(typeof topic.message_thread_id === "number" ? { threadId: topic.message_thread_id } : {}) };
  }

  async pinChatMessage(
    chatId: number | string,
    messageId: number,
    opts?: { disableNotification?: boolean },
  ): Promise<TelegramSimpleResult> {
    const r = await this.call("pinChatMessage", {
      chat_id: chatId,
      message_id: messageId,
      ...(opts?.disableNotification ? { disable_notification: true } : {}),
    });
    return { ok: r.ok, ...(r.error ? { error: r.error } : {}) };
  }
}

/** Build a real per-connection client from a decrypted token (the default factory). */
export const defaultTelegramBotClientFactory: TelegramBotClientFactory = (token) =>
  new HttpTelegramBotClient({ token });
