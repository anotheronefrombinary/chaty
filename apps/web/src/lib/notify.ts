/**
 * Web notification fan-out (SPEC §11.3 / §14.4). Reads a tenant's
 * `notification_routes` and dispatches through the credential-gated core
 * notifiers (TelegramNotifier / SheetsNotifier) — the one place that turns a
 * route row into a real Bot API / Sheets call.
 *
 * Every dispatch is BEST-EFFORT and never throws: a notification problem must
 * never break a customer reply, an agent order, or an admin status change. When
 * TELEGRAM_BOT_TOKEN / GOOGLE_SA_JSON are unset the core notifiers no-op+log, so
 * this whole module is safe with empty credentials.
 *
 * Three entry points, one per producer:
 *  - resolveNotifier()      → the core Notifier the chat handler already injects
 *                             for handoff / low-credit alerts (§14.4). Swapped in
 *                             here so those fire the real Telegram bot.
 *  - resolveOrderNotifier() → the agent create_order OrderNotifier (§11.3). The
 *                             chat handler must inject this into runAgent (FLAGGED).
 *  - RouteOrderSync         → the admin/webhook status-change fan-out (below,
 *                             re-exported through lib/orders/sync.ts).
 */
import {
  notificationRoutes,
  orders,
  withTenant,
} from "@chaty/db";
import {
  drizzleOperators,
  LoggingNotifier,
  notifyOrdersTopic,
  resolveSheetsApi,
  resolveTelegramApi,
  SheetsNotifier,
  TelegramNotifier,
  type HandoffAlert,
  type LowCreditsAlert,
  type NewOrderAlert,
  type Notifier,
  type OrderNotifier,
  type OrderPlacedEvent,
  type OrderRowInput,
  type SheetsApi,
  type TelegramApi,
} from "@chaty/core";
import type { OrderStatusSyncNotice, OrderSync } from "./orders/sync";

// ---------------------------------------------------------------------------
// Route reading
// ---------------------------------------------------------------------------

interface RouteRow {
  event: string;
  channel: string;
  target: unknown;
}

/** All notification_routes for a tenant (tenant-scoped via withTenant + RLS). */
async function readRoutes(tenantId: string): Promise<RouteRow[]> {
  return withTenant(tenantId, async (tx) => {
    const { eq } = drizzleOperators();
    return tx
      .select({
        event: notificationRoutes.event,
        channel: notificationRoutes.channel,
        target: notificationRoutes.target,
      })
      .from(notificationRoutes)
      .where(eq(notificationRoutes.tenantId, tenantId));
  });
}

interface TelegramTarget {
  chatId: string | number;
  messageThreadId?: number;
}
interface SheetsTarget {
  spreadsheetId: string;
  sheetName?: string;
}

function telegramTargets(routes: RouteRow[], event: string): TelegramTarget[] {
  const out: TelegramTarget[] = [];
  for (const r of routes) {
    if (r.channel !== "telegram" || r.event !== event) continue;
    const t = (r.target ?? {}) as { chat_id?: unknown; message_thread_id?: unknown };
    if (t.chat_id === undefined || t.chat_id === null) continue;
    out.push({
      chatId: t.chat_id as string | number,
      ...(typeof t.message_thread_id === "number" ? { messageThreadId: t.message_thread_id } : {}),
    });
  }
  return out;
}

function sheetsTargets(routes: RouteRow[], event: string): SheetsTarget[] {
  const out: SheetsTarget[] = [];
  for (const r of routes) {
    if (r.channel !== "sheets" || r.event !== event) continue;
    const t = (r.target ?? {}) as { spreadsheet_id?: unknown; sheet_name?: unknown };
    if (typeof t.spreadsheet_id !== "string" || t.spreadsheet_id === "") continue;
    out.push({
      spreadsheetId: t.spreadsheet_id,
      ...(typeof t.sheet_name === "string" && t.sheet_name ? { sheetName: t.sheet_name } : {}),
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Env / clients (memoized per process)
// ---------------------------------------------------------------------------

let telegramApi: TelegramApi | null | undefined;
let sheetsApi: SheetsApi | null | undefined;

function getTelegramApi(): TelegramApi | null {
  if (telegramApi === undefined) telegramApi = resolveTelegramApi();
  return telegramApi;
}
function getSheetsApi(): SheetsApi | null {
  if (sheetsApi === undefined) sheetsApi = resolveSheetsApi();
  return sheetsApi;
}

export function adminBaseUrl(env: Record<string, string | undefined> = process.env): string {
  const raw = env.ADMIN_BASE_URL ?? env.BETTER_AUTH_URL ?? "http://localhost:3000";
  return raw.replace(/\/+$/, "");
}

function orderDeepLink(orderId: string): string {
  return `${adminBaseUrl()}/orders?id=${orderId}`;
}

// ---------------------------------------------------------------------------
// Tenant-bot "Orders" topic delivery (§11.3 extension) — additive, best-effort.
// Posts a concise alert into the tenant's OWN pinned Orders topic (its customer
// bot), alongside the platform-bot / Sheets / email fan-out. notifyOrdersTopic
// never throws; the extra .catch() is belt-and-suspenders.
// ---------------------------------------------------------------------------

/** Short 8-char order handle for the topic line (never the money). */
function shortOrderHandle(id: string): string {
  return id.replace(/-/g, "").slice(0, 8);
}

/**
 * Concise Orders-topic line for a placed order. When the order carried §2
 * promotion adjustments, each is itemized as one `− {amount} {currency} ({name})`
 * line between the (post-adjustment) Total and the deep link.
 */
function newOrderTopicText(
  orderId: string,
  total: string,
  currency: string,
  deepLink: string,
  adjustments: ReadonlyArray<{ name: string; amount: string }> = [],
): string {
  const adjLines = adjustments.map((a) => `− ${a.amount} ${currency} (${a.name})`);
  return [
    `🛒 New order #${shortOrderHandle(orderId)}`,
    `Total: ${total} ${currency}`,
    ...adjLines,
    deepLink,
  ].join("\n");
}

/** Concise Orders-topic line for a handoff (last lines + admin deep link). */
function handoffTopicText(payload: HandoffAlert): string {
  return [
    "🙋 A customer needs a human",
    payload.reason ? `Reason: ${payload.reason}` : "",
    ...(payload.contactEmail ? [`Email: ${payload.contactEmail}`] : []),
    ...(payload.contactPhone ? [`Phone: ${payload.contactPhone}`] : []),
    ...payload.lastLines,
    payload.deepLink,
  ]
    .filter((l) => l !== "")
    .join("\n");
}

// ---------------------------------------------------------------------------
// Order enrichment (Sheets needs the full row; the alert payload doesn't carry it)
// ---------------------------------------------------------------------------

function summarizeItems(items: unknown): string {
  if (!Array.isArray(items)) return "";
  return items
    .map((it) => {
      const rec = (it ?? {}) as Record<string, unknown>;
      const qty = Number(rec.qty ?? rec.quantity ?? 1) || 1;
      const name = typeof rec.name === "string" ? rec.name : "item";
      return `${qty}x ${name}`;
    })
    .join(", ");
}

async function orderRow(tenantId: string, orderId: string): Promise<OrderRowInput | null> {
  return withTenant(tenantId, async (tx) => {
    const { and, eq } = drizzleOperators();
    const rows = await tx
      .select()
      .from(orders)
      .where(and(eq(orders.id, orderId), eq(orders.tenantId, tenantId)))
      .limit(1);
    const o = rows[0];
    if (!o) return null;
    const created = o.createdAt instanceof Date ? o.createdAt.toISOString() : String(o.createdAt ?? "");
    return {
      orderId: o.id,
      createdAt: created,
      status: o.status,
      total: String(o.total),
      currency: o.currency,
      customer: o.customerName ?? "",
      phone: o.phone ?? "",
      items: summarizeItems(o.items),
    } satisfies OrderRowInput;
  });
}

// ---------------------------------------------------------------------------
// Shared dispatchers
// ---------------------------------------------------------------------------

/** New-order fan-out: Telegram message+buttons per route, Sheets append per route. */
async function dispatchNewOrder(
  tenantId: string,
  orderId: string,
  total: string,
  currency: string,
  adjustments: ReadonlyArray<{ name: string; amount: string }> = [],
): Promise<void> {
  const routes = await readRoutes(tenantId).catch(() => [] as RouteRow[]);
  const deepLink = orderDeepLink(orderId);
  // Additive: also post into the tenant's OWN pinned Orders topic (its customer
  // bot). No-op when the tenant has no telegram bot / no pool group. Best-effort.
  // fire-and-forget — best-effort; never blocks order creation or the other alerts
  void notifyOrdersTopic(tenantId, {
    kind: "new_order",
    text: newOrderTopicText(orderId, total, currency, deepLink, adjustments),
  }).catch(() => {});
  const tg = getTelegramApi();
  for (const target of telegramTargets(routes, "new_order")) {
    const notifier = new TelegramNotifier(tg, {
      chatId: target.chatId,
      ...(target.messageThreadId !== undefined ? { messageThreadId: target.messageThreadId } : {}),
    });
    await notifier.newOrder({ tenantId, orderId, total, currency, deepLink }).catch(() => {});
  }
  const sheets = getSheetsApi();
  const sheetsRoutes = sheetsTargets(routes, "new_order");
  if (sheetsRoutes.length > 0) {
    const row = await orderRow(tenantId, orderId).catch(() => null);
    if (row) {
      for (const target of sheetsRoutes) {
        const notifier = new SheetsNotifier(sheets, {
          spreadsheetId: target.spreadsheetId,
          ...(target.sheetName ? { sheetName: target.sheetName } : {}),
        });
        await notifier.appendOrder(row).catch(() => {});
      }
    }
  }
}

// ---------------------------------------------------------------------------
// FanoutNotifier — the core Notifier the chat handler injects (§14.4)
// ---------------------------------------------------------------------------

/**
 * Reads notification_routes and dispatches handoff / low-credit / new-order
 * alerts through the platform Telegram bot (and, for orders, Google Sheets).
 * Email routing remains a stub until the §17.4 provider is chosen — it is a
 * no-op here (LoggingNotifier already captures the audit line upstream).
 */
export class FanoutNotifier implements Notifier {
  /** Keeps the v1 structured audit line (Overview "recent handoffs") alongside real dispatch. */
  private readonly logger = new LoggingNotifier();

  async handoff(payload: HandoffAlert): Promise<void> {
    await this.logger.handoff(payload).catch(() => {});
    // Additive: mirror the handoff into the tenant's own pinned Orders topic.
    // fire-and-forget — best-effort; never blocks order creation or the other alerts
  void notifyOrdersTopic(payload.tenantId, {
      kind: "handoff",
      text: handoffTopicText(payload),
    }).catch(() => {});
    const routes = await readRoutes(payload.tenantId).catch(() => [] as RouteRow[]);
    const tg = getTelegramApi();
    for (const target of telegramTargets(routes, "handoff")) {
      const notifier = new TelegramNotifier(tg, {
        chatId: target.chatId,
        ...(target.messageThreadId !== undefined ? { messageThreadId: target.messageThreadId } : {}),
      });
      await notifier.handoff(payload).catch(() => {});
    }
  }

  async lowCredits(payload: LowCreditsAlert): Promise<void> {
    await this.logger.lowCredits(payload).catch(() => {});
    const routes = await readRoutes(payload.tenantId).catch(() => [] as RouteRow[]);
    const tg = getTelegramApi();
    for (const target of telegramTargets(routes, "low_credits")) {
      const notifier = new TelegramNotifier(tg, {
        chatId: target.chatId,
        ...(target.messageThreadId !== undefined ? { messageThreadId: target.messageThreadId } : {}),
      });
      await notifier.lowCredits(payload).catch(() => {});
    }
  }

  async newOrder(payload: NewOrderAlert): Promise<void> {
    await this.logger.newOrder(payload).catch(() => {});
    await dispatchNewOrder(payload.tenantId, payload.orderId, payload.total, payload.currency);
  }
}

// ---------------------------------------------------------------------------
// OrderNotifier — the agent create_order path (§11.3)
// ---------------------------------------------------------------------------

/**
 * The OrderNotifier the create_order tool fires after an order commits. Reads
 * routes and fans out to Telegram + Sheets. FLAGGED: the chat handler must inject
 * this into runAgent (`orderNotifier: resolveOrderNotifier()`), and runAgent must
 * forward it to makeTools — that plumbing is owned by the agent-core/handler
 * files and is not wired yet.
 */
export function resolveOrderNotifier(): OrderNotifier {
  return {
    async newOrder(event: OrderPlacedEvent): Promise<void> {
      await dispatchNewOrder(
        event.tenantId,
        event.orderId,
        event.total,
        event.currency,
        event.adjustments ?? [],
      );
    },
  };
}

// ---------------------------------------------------------------------------
// RouteOrderSync — status-change fan-out (admin PATCH + Telegram button)
// ---------------------------------------------------------------------------

/**
 * SPEC §11.3: "every status change also posts a reply in the Telegram topic and
 * updates the Sheet row, so all three views stay in sync." Reads the tenant's
 * routes fresh (the `connections` hint on the notice is ignored) and dispatches.
 */
export class RouteOrderSync implements OrderSync {
  async statusChanged(notice: OrderStatusSyncNotice): Promise<void> {
    // Additive: post the transition into the tenant's own pinned Orders topic.
    // fire-and-forget — best-effort; never blocks order creation or the other alerts
  void notifyOrdersTopic(notice.tenantId, {
      kind: "status_change",
      text:
        `📦 Order #${shortOrderHandle(notice.orderId)} ${notice.fromStatus || "?"} → ${notice.toStatus}\n` +
        `Total: ${notice.total} ${notice.currency}\n${notice.deepLink}`,
    }).catch(() => {});
    const routes = await readRoutes(notice.tenantId).catch(() => [] as RouteRow[]);
    const tg = getTelegramApi();
    // Post the transition line into the order group/topic (the new_order route).
    for (const target of telegramTargets(routes, "new_order")) {
      const notifier = new TelegramNotifier(tg, {
        chatId: target.chatId,
        ...(target.messageThreadId !== undefined ? { messageThreadId: target.messageThreadId } : {}),
      });
      await notifier
        .orderStatusChanged({
          orderId: notice.orderId,
          fromStatus: notice.fromStatus || "?",
          toStatus: notice.toStatus,
          total: notice.total,
          currency: notice.currency,
          byLabel: notice.byRole || undefined,
          deepLink: notice.deepLink,
        })
        .catch(() => {});
    }
    // Update the status cell in each linked sheet.
    const sheets = getSheetsApi();
    for (const target of sheetsTargets(routes, "new_order")) {
      const notifier = new SheetsNotifier(sheets, {
        spreadsheetId: target.spreadsheetId,
        ...(target.sheetName ? { sheetName: target.sheetName } : {}),
      });
      await notifier.updateOrderStatus(notice.orderId, notice.toStatus).catch(() => {});
    }
  }
}
