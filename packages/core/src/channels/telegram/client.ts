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
 * Covers exactly the four Bot API methods the customer-bot flow needs:
 *   - getMe        → validate a pasted token + read the bot @username (connect)
 *   - setWebhook   → point the bot at /webhooks/telegram/<connectionId> with a
 *                    per-connection secret_token (connect)
 *   - deleteWebhook→ detach on disconnect
 *   - sendMessage  → deliver the agent's reply back to the customer (webhook)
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
  sendMessage(chatId: number | string, text: string): Promise<TelegramSendResult>;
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

  async sendMessage(chatId: number | string, text: string): Promise<TelegramSendResult> {
    const r = await this.call("sendMessage", {
      chat_id: chatId,
      text,
      link_preview_options: { is_disabled: true },
    });
    if (!r.ok) return { ok: false, ...(r.error ? { error: r.error } : {}) };
    const msg = (r.result ?? {}) as { message_id?: number };
    return { ok: true, ...(typeof msg.message_id === "number" ? { messageId: msg.message_id } : {}) };
  }
}

/** Build a real per-connection client from a decrypted token (the default factory). */
export const defaultTelegramBotClientFactory: TelegramBotClientFactory = (token) =>
  new HttpTelegramBotClient({ token });
