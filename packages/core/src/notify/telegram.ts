/**
 * Telegram Bot API client — the ONE platform bot (SPEC §11.3 / §11.1 / §14.4).
 *
 * A thin, injectable HTTP port so the notifier + webhook layers never touch
 * `fetch` directly and every call is unit-testable with a fake transport. The
 * real transport (`HttpTelegramApi`) talks to https://api.telegram.org and is
 * CREDENTIAL-GATED: `resolveTelegramApi` returns null when TELEGRAM_BOT_TOKEN is
 * empty, so the whole notification path degrades to a loud no-op with no live
 * calls (matching the OpenAI/Stripe key posture in this repo).
 *
 * Never throws for a delivery failure — a notification problem must never break
 * a customer reply or an admin status change (best-effort, §14.4). Every method
 * returns a small result object the caller can log.
 */
import { ORDER_STATUSES, type OrderStatus } from "../orders/schemas";

// ---------------------------------------------------------------------------
// Wire shapes (only the fields we read/write; Telegram sends far more)
// ---------------------------------------------------------------------------

export interface TelegramUser {
  id: number;
  is_bot?: boolean;
  username?: string;
  first_name?: string;
}

export interface TelegramChat {
  id: number;
  type: "private" | "group" | "supergroup" | "channel";
  title?: string;
}

export interface TelegramMessage {
  message_id: number;
  chat: TelegramChat;
  from?: TelegramUser;
  text?: string;
  message_thread_id?: number;
}

export interface TelegramChatMemberUpdated {
  chat: TelegramChat;
  from: TelegramUser;
  new_chat_member: { user: TelegramUser; status: string };
  old_chat_member?: { user: TelegramUser; status: string };
}

export interface TelegramCallbackQuery {
  id: string;
  from: TelegramUser;
  /** MaybeInaccessibleMessage — always carries chat.id even when inaccessible. */
  message?: { message_id: number; chat: TelegramChat };
  data?: string;
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  my_chat_member?: TelegramChatMemberUpdated;
  callback_query?: TelegramCallbackQuery;
}

export interface InlineKeyboardButton {
  text: string;
  /** 1-64 bytes — callback pressed → callback_query.data. */
  callback_data?: string;
  /** HTTPS / tg:// url (used for the §14.4 handoff deep link). */
  url?: string;
}

export interface InlineKeyboardMarkup {
  inline_keyboard: InlineKeyboardButton[][];
}

// ---------------------------------------------------------------------------
// The port
// ---------------------------------------------------------------------------

export interface SendMessageParams {
  chatId: number | string;
  text: string;
  /** forum topic thread for supergroups with topics (SPEC §11.3). */
  messageThreadId?: number;
  replyMarkup?: InlineKeyboardMarkup;
  /** default true — order alerts don't need link previews cluttering the topic. */
  disableWebPagePreview?: boolean;
}

export interface AnswerCallbackParams {
  callbackQueryId: string;
  text?: string;
  /** true → modal alert instead of a toast (used for "not authorized"). */
  showAlert?: boolean;
}

export interface TelegramCallResult {
  ok: boolean;
  /** message_id of a sent message, when the call returned one. */
  messageId?: number;
  /** Bot API error description, when ok=false. */
  error?: string;
}

/**
 * The subset of Bot API methods the platform bot uses. Implementations MUST be
 * best-effort and MUST NOT throw for a delivery failure.
 */
export interface TelegramApi {
  sendMessage(params: SendMessageParams): Promise<TelegramCallResult>;
  answerCallbackQuery(params: AnswerCallbackParams): Promise<TelegramCallResult>;
  editMessageReplyMarkup(params: {
    chatId: number | string;
    messageId: number;
    replyMarkup?: InlineKeyboardMarkup;
  }): Promise<TelegramCallResult>;
  /** For member-linking + group-add acknowledgements in private/group chats. */
}

// ---------------------------------------------------------------------------
// callback_data codec — {action, orderId} in ≤64 bytes (SPEC §11.3)
// ---------------------------------------------------------------------------

/** Button action → target order status (the §11.3 machine). */
export const CALLBACK_ACTIONS = {
  cf: "confirmed",
  sh: "shipped",
  co: "completed",
  cx: "cancelled",
} as const satisfies Record<string, OrderStatus>;

export type CallbackActionCode = keyof typeof CALLBACK_ACTIONS;

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** `cf:<uuid>` — 3 + 36 = 39 bytes, well under Telegram's 64-byte cap. */
export function encodeOrderCallback(
  action: CallbackActionCode,
  orderId: string,
): string {
  return `${action}:${orderId}`;
}

export interface ParsedOrderCallback {
  action: CallbackActionCode;
  toStatus: OrderStatus;
  orderId: string;
}

/** Parse+validate callback_data; null on anything malformed (fail closed). */
export function parseOrderCallback(
  data: string | undefined,
): ParsedOrderCallback | null {
  if (!data) return null;
  const idx = data.indexOf(":");
  if (idx <= 0) return null;
  const action = data.slice(0, idx);
  const orderId = data.slice(idx + 1);
  if (!(action in CALLBACK_ACTIONS)) return null;
  if (!UUID_RE.test(orderId)) return null;
  const code = action as CallbackActionCode;
  return { action: code, toStatus: CALLBACK_ACTIONS[code], orderId };
}

/**
 * Contextual inline keyboard for an order in a given status — the §11.3
 * Confirm / Cancel / Mark-shipped buttons, shown only where the transition is
 * legal. Terminal states (completed/cancelled) get no buttons.
 */
export function orderActionKeyboard(
  orderId: string,
  status: OrderStatus,
): InlineKeyboardMarkup | undefined {
  const row: InlineKeyboardButton[] = [];
  switch (status) {
    case "new":
      row.push({ text: "✅ Confirm", callback_data: encodeOrderCallback("cf", orderId) });
      row.push({ text: "❌ Cancel", callback_data: encodeOrderCallback("cx", orderId) });
      break;
    case "confirmed":
      row.push({ text: "🚚 Mark shipped", callback_data: encodeOrderCallback("sh", orderId) });
      row.push({ text: "❌ Cancel", callback_data: encodeOrderCallback("cx", orderId) });
      break;
    case "shipped":
      row.push({ text: "📦 Mark completed", callback_data: encodeOrderCallback("co", orderId) });
      break;
    default:
      return undefined; // completed | cancelled → terminal, no buttons
  }
  return { inline_keyboard: [row] };
}

/** Type-guard used by the webhook when reading arbitrary status text. */
export function isOrderStatus(value: string): value is OrderStatus {
  return (ORDER_STATUSES as readonly string[]).includes(value);
}

// ---------------------------------------------------------------------------
// HttpTelegramApi — the real transport (credential-gated)
// ---------------------------------------------------------------------------

/** Minimal fetch shape so tests can inject a fake without DOM lib types. */
export type FetchLike = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body: string;
  },
) => Promise<{ ok: boolean; status: number; text: () => Promise<string> }>;

export interface HttpTelegramApiOptions {
  token: string;
  /** default https://api.telegram.org */
  baseUrl?: string;
  /** injected for tests; defaults to global fetch. */
  fetchImpl?: FetchLike;
}

export class HttpTelegramApi implements TelegramApi {
  private readonly token: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;

  constructor(opts: HttpTelegramApiOptions) {
    this.token = opts.token;
    this.baseUrl = (opts.baseUrl ?? "https://api.telegram.org").replace(/\/+$/, "");
    this.fetchImpl = opts.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
  }

  private async call(method: string, body: Record<string, unknown>): Promise<TelegramCallResult> {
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
      const result = parsed.result as { message_id?: number } | undefined;
      return {
        ok: true,
        ...(result?.message_id !== undefined ? { messageId: result.message_id } : {}),
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  sendMessage(params: SendMessageParams): Promise<TelegramCallResult> {
    return this.call("sendMessage", {
      chat_id: params.chatId,
      text: params.text,
      ...(params.messageThreadId !== undefined
        ? { message_thread_id: params.messageThreadId }
        : {}),
      ...(params.replyMarkup ? { reply_markup: params.replyMarkup } : {}),
      link_preview_options: { is_disabled: params.disableWebPagePreview ?? true },
    });
  }

  answerCallbackQuery(params: AnswerCallbackParams): Promise<TelegramCallResult> {
    return this.call("answerCallbackQuery", {
      callback_query_id: params.callbackQueryId,
      ...(params.text ? { text: params.text } : {}),
      ...(params.showAlert ? { show_alert: true } : {}),
    });
  }

  editMessageReplyMarkup(params: {
    chatId: number | string;
    messageId: number;
    replyMarkup?: InlineKeyboardMarkup;
  }): Promise<TelegramCallResult> {
    return this.call("editMessageReplyMarkup", {
      chat_id: params.chatId,
      message_id: params.messageId,
      ...(params.replyMarkup ? { reply_markup: params.replyMarkup } : {}),
    });
  }
}

/** The one platform bot token (BotFather) — founder-provided, empty here. */
export function telegramBotToken(
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  const t = env.TELEGRAM_BOT_TOKEN?.trim();
  return t ? t : undefined;
}

/** The @BotUsername for building t.me/<username>?start=<nonce> deep links. */
export function telegramBotUsername(
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  const u = env.TELEGRAM_BOT_USERNAME?.trim();
  return u ? u.replace(/^@/, "") : undefined;
}

/** Shared-secret configured on setWebhook; sent back as a header per update. */
export function telegramWebhookSecret(
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  const s = env.TELEGRAM_WEBHOOK_SECRET?.trim();
  return s ? s : undefined;
}

/**
 * Real Telegram client, or null when the platform bot token is unset. Callers
 * treat null as "not configured" → loud no-op, never a live call.
 */
export function resolveTelegramApi(
  env: Record<string, string | undefined> = process.env,
  fetchImpl?: FetchLike,
): TelegramApi | null {
  const token = telegramBotToken(env);
  if (!token) return null;
  return new HttpTelegramApi({ token, ...(fetchImpl ? { fetchImpl } : {}) });
}
