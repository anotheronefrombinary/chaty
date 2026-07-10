/**
 * Order sync/notify seam (SPEC §11.3: "every status change also posts a reply in
 * the Telegram topic and updates the Sheet row, so all three views stay in
 * sync").
 *
 * This is the producer side the admin PATCH handler fires after a status change
 * commits. It is deliberately a thin, injectable port:
 *
 *  - The DURABLE record of the change is the `order_events` row the service
 *    already wrote inside withTenant — that is the source of truth and is never
 *    at risk if delivery fails.
 *  - The DELIVERY (real Telegram sendMessage into the tenant's group/topic, real
 *    Google Sheets row update) is owned by the phase-2 notification-bot / sheets
 *    agents and is CREDENTIAL-GATED: TELEGRAM_BOT_TOKEN and GOOGLE_SA_JSON are
 *    empty in this environment. Until those clients land and the creds are set,
 *    the default sink logs one structured line per configured channel — loud,
 *    greppable, never silent, and never throwing into the response path.
 *
 * FLAGGED to the integrator: when the notification-bot agent ships its Bot API
 * client and the sheets agent ships its Sheets client, `resolveOrderSync` should
 * hand each configured `notification_routes` row to the matching client. The
 * route handler contract (fire-and-forget, best-effort) does not change.
 */

import type { OrderConnections } from "@/app/api/admin/orders/_lib";
import { RouteOrderSync } from "../notify";

/** A status change that should fan out to the tenant's linked channels. */
export interface OrderStatusSyncNotice {
  tenantId: string;
  orderId: string;
  fromStatus: string;
  toStatus: string;
  total: string;
  currency: string;
  /** Absolute admin deep link to the order (built by the handler). */
  deepLink: string;
  /** Who made the change (recorded alongside the order_events row). */
  byUserId: string;
  byRole: string;
  /** The channels currently linked for the tenant (read from notification_routes). */
  connections: OrderConnections;
}

/**
 * Best-effort fan-out. Implementations MUST NOT throw for a delivery failure —
 * a notification problem can never break the admin's status change (the handler
 * also try/catches; defense in depth).
 */
export interface OrderSync {
  statusChanged(notice: OrderStatusSyncNotice): Promise<void>;
}

/** One structured log line — same posture as @chaty/core's LoggingNotifier. */
export interface OrderSyncLogRecord {
  event: "order_status_sync";
  [key: string]: unknown;
}

export type OrderSyncLogSink = (record: OrderSyncLogRecord) => void;

const defaultSink: OrderSyncLogSink = (record) => {
  console.info(
    JSON.stringify({ level: "info", source: "chaty.orders.sync", ...record }),
  );
};

/** True when a real Telegram Bot API delivery could run (token present, §11.3). */
export function telegramConfigured(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return !!env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_BOT_TOKEN.trim() !== "";
}

/** True when a real Google Sheets delivery could run (service account present). */
export function sheetsConfigured(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return !!env.GOOGLE_SA_JSON && env.GOOGLE_SA_JSON.trim() !== "";
}

/**
 * The v1 default sink. For every linked channel it emits a structured line
 * capturing what WOULD be delivered, tagged with whether the channel's real
 * client is credential-configured yet. This is genuinely useful in production
 * as the audit trail behind the "syncs" and is the drop-in point for the real
 * clients (see the file header).
 */
export class LoggingOrderSync implements OrderSync {
  private readonly log: OrderSyncLogSink;
  private readonly env: Record<string, string | undefined>;

  constructor(
    log: OrderSyncLogSink = defaultSink,
    env: Record<string, string | undefined> = process.env,
  ) {
    this.log = log;
    this.env = env;
  }

  async statusChanged(notice: OrderStatusSyncNotice): Promise<void> {
    const base = {
      event: "order_status_sync" as const,
      tenantId: notice.tenantId,
      orderId: notice.orderId,
      from: notice.fromStatus,
      to: notice.toStatus,
      total: notice.total,
      currency: notice.currency,
      byUserId: notice.byUserId,
      byRole: notice.byRole,
      deepLink: notice.deepLink,
    };

    try {
      if (notice.connections.telegram.linked) {
        this.log({
          ...base,
          channel: "telegram",
          delivered: false,
          configured: telegramConfigured(this.env),
          todo: "wire the phase-2 platform Telegram bot sendMessage (§11.3)",
        });
      }
      if (notice.connections.sheets.linked) {
        this.log({
          ...base,
          channel: "sheets",
          delivered: false,
          configured: sheetsConfigured(this.env),
          todo: "wire the phase-2 Google Sheets row update (§11.3)",
        });
      }
      // Nothing linked → still leave a trace so the change is observable.
      if (
        !notice.connections.telegram.linked &&
        !notice.connections.sheets.linked
      ) {
        this.log({ ...base, channel: "none", delivered: false });
      }
    } catch {
      /* best-effort: a logging failure must never break the status change */
    }
  }
}

/**
 * The order-sync fan-out the admin PATCH + Telegram-button paths fire. Returns
 * the real route-driven sync (Telegram topic post + Google Sheets status cell,
 * both credential-gated). `LoggingOrderSync` remains exported for tests and as
 * the structured-log posture when nothing is linked. See @/lib/notify.
 */
export function resolveOrderSync(): OrderSync {
  return new RouteOrderSync();
}
