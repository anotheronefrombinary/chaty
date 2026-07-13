/**
 * Order-alert delivery into the tenant's pinned "Orders" forum topic (SPEC §11.3
 * extension). ADDITIVE to the platform-bot / Sheets / email fan-out: when a
 * tenant runs its own Telegram customer bot AND has an eligible capacity-pool
 * group, a concise order alert is ALSO posted into that group's pinned Orders
 * topic — through the TENANT's own bot, not the ONE platform bot.
 *
 * Two pieces:
 *   - resolveTenantTelegramBotClient: read the tenant's ACTIVE telegram
 *     channel_connection (tenant-scoped, RLS) and build a per-connection Bot API
 *     client from its DECRYPTED token — the SAME decrypt path the customer
 *     webhook uses (getChannelConnection → connectionBotToken); no crypto is
 *     re-implemented here and the token is NEVER logged.
 *   - notifyOrdersTopic: resolve the client → ensureOrdersTopic (idempotent) →
 *     sendMessage into the topic. BEST-EFFORT: every failure (no connection, no
 *     pool group, a Bot API error, a DB hiccup) is swallowed so it can never
 *     break order creation or the existing alerts.
 *
 * Iron rule 2: every DB read opens its own withTenant. The Telegram transport is
 * the injectable TelegramBotClient (built from the decrypted token) — unit-
 * testable with a fake, no network.
 */
import { channelConnections, withTenant } from "@chaty/db";
import { drizzleOperators } from "../../products/operators";
import { getChannelConnection } from "../resolve";
import { connectionBotToken } from "./bridge";
import { defaultTelegramBotClientFactory, type TelegramBotClient } from "./client";
import { ensureOrdersTopic } from "./inbox";

/**
 * Resolve a per-connection Bot API client for the tenant's ACTIVE telegram
 * channel. Returns null when the tenant has no active telegram connection, or the
 * connection's credentials can't be decrypted, or it carries no bot token. Never
 * throws for a missing connection; never logs the token.
 */
export async function resolveTenantTelegramBotClient(
  tenantId: string,
): Promise<TelegramBotClient | null> {
  // The tenant's active telegram connection id (tenant-scoped read under RLS).
  const connectionId = await withTenant(tenantId, async (tx) => {
    const { and, eq } = drizzleOperators();
    const rows = await tx
      .select({ id: channelConnections.id })
      .from(channelConnections)
      .where(
        and(
          eq(channelConnections.tenantId, tenantId),
          eq(channelConnections.platform, "telegram"),
          eq(channelConnections.status, "active"),
        ),
      )
      .orderBy(channelConnections.createdAt) // deterministic; one active bot in practice
      .limit(1);
    return rows[0]?.id ?? null;
  });
  if (!connectionId) return null;

  // Reuse the customer-webhook decrypt path (tenant-scoped): resolve + decrypt
  // the credentials, then read the bot token the same way the bridge does.
  const connection = await getChannelConnection(tenantId, connectionId);
  if (!connection) return null;
  const token = connectionBotToken(connection);
  if (!token) return null;

  return defaultTelegramBotClientFactory(token);
}

/** A concise order alert to post into the tenant's pinned Orders topic. */
export interface OrdersTopicAlert {
  kind: "new_order" | "handoff" | "status_change";
  /** The already-rendered, on-brand message text (built by the fan-out). */
  text: string;
}

/** Injection seam (tests supply a fake bot resolver; production uses the default). */
export interface NotifyOrdersTopicDeps {
  /** Resolve the tenant's bot client (default: resolveTenantTelegramBotClient). */
  resolveBotClient?: (tenantId: string) => Promise<TelegramBotClient | null>;
}

/**
 * Post `alert.text` into the tenant's pinned Orders topic via its OWN bot.
 * No-op when the tenant has no active telegram bot (resolve → null) or no
 * eligible pool group (ensureOrdersTopic → null). Fully BEST-EFFORT: a resolve,
 * ensure, or send failure is swallowed so it never throws into the caller.
 */
export async function notifyOrdersTopic(
  tenantId: string,
  alert: OrdersTopicAlert,
  deps: NotifyOrdersTopicDeps = {},
): Promise<void> {
  try {
    const resolve = deps.resolveBotClient ?? resolveTenantTelegramBotClient;
    const botClient = await resolve(tenantId);
    if (!botClient) return;
    const ref = await ensureOrdersTopic(tenantId, botClient);
    if (!ref) return; // no pool group → no Orders topic → no-op
    await botClient.sendMessage(ref.groupChatId, alert.text, {
      messageThreadId: ref.topicId,
    });
  } catch {
    // best-effort: an order alert can never break order creation or other alerts.
  }
}
