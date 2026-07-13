/**
 * Telegram customer-bot connect flow (SPEC §11.1 / §14.6).
 *
 * The contract the integrations UI (agent F) calls: the tenant pastes their
 * BotFather token → we
 *   (1) validate the token shape and confirm it live via getMe (→ the bot's
 *       @username, stamped as the connection's external_ref);
 *   (2) mint a random per-connection webhook secret_token;
 *   (3) store { botToken, secretToken } ENCRYPTED (§14.6 AES-256-GCM) in
 *       channel_connections — one row per (tenant, telegram bot @username);
 *   (4) setWebhook → https://<public>/webhooks/telegram/<connectionId> with that
 *       secret, so every future delivery carries X-Telegram-Bot-Api-Secret-Token
 *       and the adapter can verify it.
 *
 * CREDENTIAL-GATED and fail-safe: a malformed token, a token Telegram rejects,
 * or a setWebhook failure returns a typed error — the connection is left/marked
 * `failed` so the UI shows a clear "couldn't connect", never a crash. Plaintext
 * tokens are never stored or logged (only the ciphertext blob hits the DB).
 */
import { randomBytes } from "node:crypto";
import { channelConnections, withTenant } from "@chaty/db";
import { encryptCredential } from "../../crypto/credential";
import { drizzleOperators } from "../../products/operators";
import { getChannelConnection } from "../resolve";
import {
  defaultTelegramBotClientFactory,
  type TelegramBotClientFactory,
} from "./client";
import type { TelegramChannelCredentials } from "./adapter";

/** BotFather tokens look like `<digits>:<35+ url-safe chars>`. A cheap pre-check. */
export function isLikelyBotToken(token: string): boolean {
  return /^\d{5,}:[A-Za-z0-9_-]{30,}$/.test(token.trim());
}

/** A fresh per-connection secret_token: 32 random bytes hex (64 chars, [0-9a-f] ⊂ Telegram's allowed set). */
export function generateWebhookSecret(): string {
  return randomBytes(32).toString("hex");
}

/** The public webhook URL Telegram delivers to for this connection (§11.1). */
export function telegramWebhookUrl(baseUrl: string, connectionId: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/webhooks/telegram/${connectionId}`;
}

/**
 * The PUBLIC base URL Telegram must reach (HTTPS). Distinct from the admin base
 * URL: setWebhook rejects non-HTTPS/localhost, so this defaults to the live site.
 */
export function resolveChannelPublicBaseUrl(
  env: Record<string, string | undefined> = process.env,
): string {
  const raw =
    env.CHANNEL_WEBHOOK_BASE_URL ??
    env.PUBLIC_BASE_URL ??
    env.ADMIN_BASE_URL ??
    env.BETTER_AUTH_URL ??
    "https://chaty.ge";
  return raw.replace(/\/+$/, "");
}

export interface ConnectTelegramInput {
  tenantId: string;
  /** Raw BotFather token pasted by the tenant. */
  botToken: string;
  /** Public HTTPS base (defaults to resolveChannelPublicBaseUrl(env)). */
  baseUrl?: string;
}

export interface ConnectTelegramDeps {
  clientFactory?: TelegramBotClientFactory;
  env?: Record<string, string | undefined>;
}

export type ConnectTelegramResult =
  | { ok: true; connectionId: string; botUsername: string; webhookUrl: string }
  | {
      ok: false;
      error: "invalid_token_format" | "unauthorized" | "bot_username_missing" | "set_webhook_failed";
      /** present once the row exists (setWebhook stage failures) */
      connectionId?: string;
      botUsername?: string;
      /** a short, secret-free detail for the UI/log */
      detail?: string;
    };

/**
 * Connect (or reconnect) a tenant's Telegram customer bot. Idempotent per
 * (tenant, bot @username): reconnecting the same bot rotates the secret and
 * re-points the webhook on the existing row rather than duplicating it.
 */
export async function connectTelegramChannel(
  input: ConnectTelegramInput,
  deps: ConnectTelegramDeps = {},
): Promise<ConnectTelegramResult> {
  const env = deps.env ?? process.env;
  const factory = deps.clientFactory ?? defaultTelegramBotClientFactory;
  const token = input.botToken.trim();

  if (!isLikelyBotToken(token)) return { ok: false, error: "invalid_token_format" };

  const client = factory(token);

  // (1) validate the token live + read the @username.
  const me = await client.getMe();
  if (!me.ok) return { ok: false, error: "unauthorized", ...(me.error ? { detail: me.error } : {}) };
  if (!me.username) return { ok: false, error: "bot_username_missing" };
  const botUsername = me.username;

  // (2) mint the per-connection secret and (3) encrypt the credentials.
  const secretToken = generateWebhookSecret();
  const credentials: TelegramChannelCredentials = { botToken: token, secretToken };
  const cipher = encryptCredential(credentials, { env });

  // (3) upsert the row (one per tenant+platform+external_ref). Manual select-then
  // write inside the tenant's RLS context — avoids partial-unique conflict-target
  // subtleties and re-uses the existing row on reconnect.
  const connectionId = await withTenant(input.tenantId, async (tx) => {
    const { and, eq } = drizzleOperators();
    const existing = await tx
      .select({ id: channelConnections.id })
      .from(channelConnections)
      .where(
        and(
          eq(channelConnections.tenantId, input.tenantId),
          eq(channelConnections.platform, "telegram"),
          eq(channelConnections.externalRef, botUsername),
        ),
      )
      .limit(1);
    if (existing[0]) {
      await tx
        .update(channelConnections)
        .set({ credentials: cipher, status: "active" })
        .where(eq(channelConnections.id, existing[0].id));
      return existing[0].id;
    }
    const [created] = await tx
      .insert(channelConnections)
      .values({
        tenantId: input.tenantId,
        platform: "telegram",
        credentials: cipher,
        externalRef: botUsername,
        status: "active",
      })
      .returning({ id: channelConnections.id });
    if (!created) throw new Error("connectTelegramChannel: INSERT returned no row");
    return created.id;
  });

  // (4) point the bot at our per-connection webhook with the secret.
  const baseUrl = input.baseUrl ?? resolveChannelPublicBaseUrl(env);
  const webhookUrl = telegramWebhookUrl(baseUrl, connectionId);
  const set = await client.setWebhook({
    url: webhookUrl,
    secretToken,
    // "message" carries private customer DMs AND operator replies in group
    // topics (§11.1 bridge B); "my_chat_member" is needed so the bot learns a
    // group's chat id the moment it is added (bridge A / group capture).
    allowedUpdates: ["message", "my_chat_member"],
    dropPendingUpdates: true,
  });
  if (!set.ok) {
    // The row exists but the webhook isn't live → mark failed so the banner shows.
    await withTenant(input.tenantId, async (tx) => {
      const { eq } = drizzleOperators();
      await tx.update(channelConnections).set({ status: "failed" }).where(eq(channelConnections.id, connectionId));
    }).catch(() => {});
    return {
      ok: false,
      error: "set_webhook_failed",
      connectionId,
      botUsername,
      ...(set.error ? { detail: set.error } : {}),
    };
  }

  return { ok: true, connectionId, botUsername, webhookUrl };
}

export interface DisconnectTelegramResult {
  ok: boolean;
  /** true when Telegram confirmed the webhook was removed (best-effort). */
  webhookRemoved?: boolean;
  error?: string;
}

/**
 * Disconnect a tenant's Telegram bot: detach the webhook (best-effort, using the
 * stored token) and mark the connection `disabled`. The row is kept (not deleted)
 * so the conversation history stays attributable; a later reconnect re-activates
 * it. Tenant-scoped — only the owning tenant can disable its own connection.
 */
export async function disconnectTelegramChannel(
  tenantId: string,
  connectionId: string,
  deps: ConnectTelegramDeps = {},
): Promise<DisconnectTelegramResult> {
  const factory = deps.clientFactory ?? defaultTelegramBotClientFactory;
  const conn = await getChannelConnection(tenantId, connectionId);
  if (!conn || conn.platform !== "telegram") return { ok: false, error: "not_found" };

  let webhookRemoved = false;
  const botToken = typeof conn.credentials.botToken === "string" ? conn.credentials.botToken : undefined;
  if (botToken) {
    const res = await factory(botToken).deleteWebhook(true).catch(() => ({ ok: false }));
    webhookRemoved = res.ok;
  }

  await withTenant(tenantId, async (tx) => {
    const { and, eq } = drizzleOperators();
    await tx
      .update(channelConnections)
      .set({ status: "disabled" })
      .where(and(eq(channelConnections.id, connectionId), eq(channelConnections.tenantId, tenantId)));
  });

  return { ok: true, webhookRemoved };
}
