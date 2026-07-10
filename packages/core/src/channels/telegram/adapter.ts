/**
 * TelegramChannelAdapter — the concrete §11.1 customer-bot ChannelAdapter.
 *
 * Registered on the foundation's `channelAdapterRegistry`; the per-connection
 * webhook route (apps/web/src/app/webhooks/telegram/[connectionId]) resolves the
 * connection, then drives this adapter:
 *   - verifyWebhook: constant-time compare of the X-Telegram-Bot-Api-Secret-Token
 *     header against the PER-CONNECTION secret stored (encrypted) in the
 *     connection's credentials. Telegram sets this header on every delivery when
 *     the webhook was registered with `secret_token` (setWebhook, §11.1).
 *   - parseInbound: a Telegram Update → the normalized {externalUserId, text, …}
 *     the dispatcher persists + feeds the SAME agent as the widget.
 *   - sendMessage: Bot API sendMessage via an INJECTABLE per-connection client
 *     built from the connection's DECRYPTED bot token.
 *
 * CREDENTIAL-GATED (like OpenAI): a missing token or secret is a clean typed
 * failure, never a throw. The adapter never sees ciphertext (resolve.ts decrypts
 * upstream) and never logs the token/secret.
 */
import { timingSafeEqual } from "node:crypto";
import type {
  ChannelAdapter,
  ChannelConnection,
  ChannelPlatform,
  ChannelSendResult,
  ChannelWebhookRequest,
  InboundAttachment,
  NormalizedInbound,
  WebhookVerification,
} from "../types";
import {
  defaultTelegramBotClientFactory,
  type TelegramBotClientFactory,
} from "./client";

/** The header Telegram echoes the setWebhook `secret_token` back in (lowercased). */
export const TELEGRAM_SECRET_HEADER = "x-telegram-bot-api-secret-token";

/**
 * The decrypted credential shape for a telegram channel_connection. `connect.ts`
 * writes exactly this (encrypted); resolve.ts decrypts it back into
 * connection.credentials before the adapter runs.
 */
export interface TelegramChannelCredentials {
  /** BotFather token — the per-connection bot identity. */
  botToken: string;
  /** Per-connection webhook secret_token (registered via setWebhook). */
  secretToken: string;
}

function readCreds(conn: ChannelConnection): Partial<TelegramChannelCredentials> {
  const c = conn.credentials as Record<string, unknown>;
  return {
    ...(typeof c.botToken === "string" ? { botToken: c.botToken } : {}),
    ...(typeof c.secretToken === "string" ? { secretToken: c.secretToken } : {}),
  };
}

/** Constant-time secret comparison; length-guarded so timingSafeEqual never throws. */
function secretMatches(header: string | null | undefined, expected: string): boolean {
  if (!header || !expected) return false;
  const a = Buffer.from(header);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

// ---------------------------------------------------------------------------
// Inbound Telegram wire shapes (only the fields parseInbound reads)
// ---------------------------------------------------------------------------

interface TgUser {
  id: number;
  is_bot?: boolean;
  first_name?: string;
  last_name?: string;
  username?: string;
}

interface TgChat {
  id: number;
  type: string;
}

interface TgMessage {
  message_id: number;
  from?: TgUser;
  chat?: TgChat;
  text?: string;
  caption?: string;
  photo?: unknown[];
  document?: { file_name?: string; mime_type?: string };
  video?: { mime_type?: string };
  audio?: { mime_type?: string };
  voice?: { mime_type?: string };
  sticker?: unknown;
  location?: unknown;
  contact?: unknown;
}

interface TgUpdate {
  update_id?: number;
  message?: TgMessage;
}

/** Human display name from a Telegram user, best-effort (first+last, else @username). */
function displayNameOf(from: TgUser): string | undefined {
  const full = [from.first_name, from.last_name].filter((p) => typeof p === "string" && p !== "").join(" ");
  if (full !== "") return full;
  if (typeof from.username === "string" && from.username !== "") return `@${from.username}`;
  return undefined;
}

/** Non-lossy note of any media on an otherwise-text message (the agent stays text-only in v1). */
function collectAttachments(msg: TgMessage): InboundAttachment[] {
  const out: InboundAttachment[] = [];
  if (Array.isArray(msg.photo) && msg.photo.length > 0) out.push({ type: "image" });
  if (msg.document) {
    out.push({
      type: "file",
      ...(msg.document.file_name ? { name: msg.document.file_name } : {}),
      ...(msg.document.mime_type ? { mimeType: msg.document.mime_type } : {}),
    });
  }
  if (msg.video) out.push({ type: "video", ...(msg.video.mime_type ? { mimeType: msg.video.mime_type } : {}) });
  if (msg.audio) out.push({ type: "audio", ...(msg.audio.mime_type ? { mimeType: msg.audio.mime_type } : {}) });
  if (msg.voice) out.push({ type: "audio", ...(msg.voice.mime_type ? { mimeType: msg.voice.mime_type } : {}) });
  if (msg.sticker) out.push({ type: "sticker" });
  if (msg.location) out.push({ type: "location" });
  if (msg.contact) out.push({ type: "contact" });
  return out;
}

// ---------------------------------------------------------------------------
// The adapter
// ---------------------------------------------------------------------------

export interface TelegramChannelAdapterOptions {
  /** Injected for tests — build a per-connection Bot API client from a token. */
  clientFactory?: TelegramBotClientFactory;
}

export class TelegramChannelAdapter implements ChannelAdapter {
  readonly platform: ChannelPlatform = "telegram";
  private readonly clientFactory: TelegramBotClientFactory;

  constructor(opts: TelegramChannelAdapterOptions = {}) {
    this.clientFactory = opts.clientFactory ?? defaultTelegramBotClientFactory;
  }

  /**
   * Authentic iff the delivery carries the per-connection secret_token header.
   * Telegram only ever POSTs to a webhook (no GET challenge like Meta), so a
   * non-POST is rejected. A connection missing its secret is a failed connection
   * (can't be verified) → rejected, never a throw.
   */
  verifyWebhook(req: ChannelWebhookRequest): WebhookVerification {
    if (req.method.toUpperCase() !== "POST") {
      return { ok: false, reason: "method_not_allowed" };
    }
    const { secretToken } = readCreds(req.connection);
    if (!secretToken) return { ok: false, reason: "no_secret_configured" };
    const header = req.headers[TELEGRAM_SECRET_HEADER];
    return secretMatches(header, secretToken)
      ? { ok: true }
      : { ok: false, reason: "bad_secret" };
  }

  /**
   * A Telegram Update → zero or one normalized inbound. Only fresh `message`
   * updates are processed (edits/other update types are ignored so a customer
   * editing a sent message never re-charges a reply). A service message with no
   * text/caption and no media yields nothing.
   */
  parseInbound(body: unknown): NormalizedInbound[] {
    if (body === null || typeof body !== "object") return [];
    const update = body as TgUpdate;
    const msg = update.message;
    if (!msg || !msg.from || typeof msg.from.id !== "number") return [];

    const text = typeof msg.text === "string" ? msg.text : typeof msg.caption === "string" ? msg.caption : "";
    const attachments = collectAttachments(msg);
    if (text === "" && attachments.length === 0) return [];

    const displayName = displayNameOf(msg.from);
    const inbound: NormalizedInbound = {
      externalUserId: String(msg.from.id),
      text,
      ...(typeof msg.message_id === "number" ? { externalMessageId: String(msg.message_id) } : {}),
      ...(displayName ? { displayName } : {}),
      ...(attachments.length > 0 ? { attachments } : {}),
    };
    return [inbound];
  }

  /**
   * Send the agent's reply back to the customer. `externalUserId` is the sender's
   * Telegram id, which for a private chat with the bot is also the chat_id. Uses
   * a per-connection client built from the DECRYPTED bot token. Best-effort:
   * returns a typed failure, never throws (a missing token can't crash a reply).
   */
  async sendMessage(
    conn: ChannelConnection,
    externalUserId: string,
    text: string,
  ): Promise<ChannelSendResult> {
    const { botToken } = readCreds(conn);
    if (!botToken) return { ok: false, error: "missing_bot_token" };
    const client = this.clientFactory(botToken);
    const res = await client.sendMessage(externalUserId, text);
    return res.ok
      ? { ok: true, ...(res.messageId !== undefined ? { externalMessageId: String(res.messageId) } : {}) }
      : { ok: false, ...(res.error ? { error: res.error } : {}) };
  }
}
