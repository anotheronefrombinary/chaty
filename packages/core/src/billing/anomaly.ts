/**
 * Spend-anomaly detection + owner push (SPEC §14.7).
 *
 * §14.7 flags a tenant whose most-recent-day cost exceeds 5× its trailing-30-day
 * mean daily cost — "catch abuse or a runaway loop before the LiteLLM budget cap
 * does." The /platform console already SHOWS this feed; this module additionally
 * PUSHES each anomaly to the owner's Telegram through the same platform-bot +
 * notification_routes machinery the FanoutNotifier uses (§14.4), so the alert
 * reaches the owner's phone without them watching the console.
 *
 * CREDENTIAL-GATED: the push resolves the platform Telegram client and no-ops
 * cleanly (a loud log line, no live call) when TELEGRAM_BOT_TOKEN is unset — the
 * same posture as every other channel. Best-effort throughout: a delivery
 * failure never throws into the nightly job.
 */
import { dangerouslyCrossTenantDb, notificationRoutes, withTenant } from "@chaty/db";
import { drizzleOperators } from "../products/operators";
import { resolveTelegramApi, type TelegramApi } from "../notify/telegram";

/** §14.7 anomaly threshold: today's cost > 5× the trailing-30-day mean. */
export const SPEND_ANOMALY_MULTIPLIER = 5;

export interface SpendAnomaly {
  tenantId: string;
  tenantName: string;
  /** most-recent-day cost (USD). */
  todayCostUsd: number;
  /** trailing 30-day mean daily cost (USD). */
  trailingMeanUsd: number;
  /** todayCostUsd / trailingMeanUsd. */
  ratio: number;
}

type AnomalySqlRow = {
  tenant_id: string;
  tenant_name: string;
  today_cost: number | string;
  mean_prev: number | string;
};

export interface DetectAnomaliesOptions {
  /** Scope to specific tenants (tests / targeted checks). Default: all tenants. */
  tenantIds?: string[];
  /** Override the 5× multiplier (tests). */
  multiplier?: number;
  /**
   * The UTC day (YYYY-MM-DD) to evaluate as the "spike" day, compared against the
   * 30 days before it. Defaults to the current UTC day (the console's live
   * semantics). The nightly job pins this to the day it just reconciled so the
   * push evaluates a COMPLETE day, not the few hours since 00:00 UTC.
   */
  day?: string;
}

/**
 * Tenants whose reference-day cost exceeds `multiplier` × their trailing-30-day
 * mean daily cost (§14.7). Cross-tenant aggregate on the ops pool (BYPASSRLS) —
 * the sanctioned platform-analytics path. is_playground rows are excluded
 * (internal-key traffic, §14.2). Same 5× rule as the console feed.
 *
 * Per (tenant, day) the cost PREFERS the reconciled tenant_daily.cost_usd (leg-2
 * true LiteLLM spend, §5.6/§14.7) and falls back to the granular
 * messages.cost_usd sum for any day not yet reconciled — notably the current
 * (reference) day, which nightly leg-2 hasn't rolled up yet. Without this the
 * alarm read only messages.cost_usd (which the reply path now populates); before
 * that population it silently returned [].
 */
export async function detectSpendAnomalies(
  options: DetectAnomaliesOptions = {},
): Promise<SpendAnomaly[]> {
  const { sql } = drizzleOperators();
  const multiplier = options.multiplier ?? SPEND_ANOMALY_MULTIPLIER;
  const ids =
    options.tenantIds && options.tenantIds.length > 0 ? options.tenantIds : null;
  const idList = ids ? sql.join(ids.map((id) => sql`${id}`), sql`, `) : null;
  const msgScope = idList ? sql`and m.tenant_id::text in (${idList})` : sql``;
  const tdScope = idList ? sql`and td.tenant_id::text in (${idList})` : sql``;
  // The reference ("spike") day, as a UTC date. Trailing window is the 30 days
  // before it. Day buckets are UTC calendar days.
  const refDay = options.day ? sql`${options.day}::date` : sql`(now() at time zone 'UTC')::date`;

  const res = await dangerouslyCrossTenantDb().execute(sql`
    with msg_daily as (
      select m.tenant_id,
             (m.created_at at time zone 'UTC')::date as day,
             sum(m.cost_usd) as cost
        from messages m
       where m.is_playground = false and m.cost_usd is not null
         and (m.created_at at time zone 'UTC')::date >  (${refDay}) - 31
         and (m.created_at at time zone 'UTC')::date <= (${refDay})
         ${msgScope}
       group by 1, 2
    ),
    td_daily as (
      select td.tenant_id, td.day, td.cost_usd as cost
        from tenant_daily td
       where td.day >  (${refDay}) - 31
         and td.day <= (${refDay})
         ${tdScope}
    ),
    daily as (
      select coalesce(td.tenant_id, mm.tenant_id) as tenant_id,
             coalesce(td.day, mm.day)             as day,
             coalesce(td.cost, mm.cost, 0)        as cost
        from msg_daily mm
        full outer join td_daily td
          on td.tenant_id = mm.tenant_id and td.day = mm.day
    ),
    agg as (
      select d.tenant_id,
             coalesce(sum(d.cost) filter (where d.day = (${refDay})), 0) as today_cost,
             avg(d.cost) filter (
               where d.day <  (${refDay})
                 and d.day >= (${refDay}) - 30
             ) as mean_prev
        from daily d
       group by d.tenant_id
    )
    select a.tenant_id::text as tenant_id, t.name as tenant_name, a.today_cost, a.mean_prev
      from agg a
      join tenants t on t.id = a.tenant_id
     where a.mean_prev is not null and a.mean_prev > 0
       and a.today_cost > ${multiplier} * a.mean_prev
     order by (a.today_cost / a.mean_prev) desc`);

  return (res.rows as AnomalySqlRow[]).map((r) => {
    const today = Number(r.today_cost ?? 0);
    const mean = Number(r.mean_prev ?? 0);
    return {
      tenantId: r.tenant_id,
      tenantName: r.tenant_name,
      todayCostUsd: today,
      trailingMeanUsd: mean,
      ratio: mean > 0 ? today / mean : 0,
    };
  });
}

// ---------------------------------------------------------------------------
// Push
// ---------------------------------------------------------------------------

/** The owner-facing anomaly message (no PII, no creds). */
export function spendAnomalyMessage(a: SpendAnomaly): string {
  return [
    `⚠️ ${a.tenantName}: assistant cost spiked ${a.ratio.toFixed(1)}× today`,
    `Today $${a.todayCostUsd.toFixed(2)} vs 30-day avg $${a.trailingMeanUsd.toFixed(2)}/day.`,
    "Possible abuse or a runaway loop — worth a look.",
  ].join("\n");
}

export interface PushAnomaliesOptions {
  /**
   * Platform Telegram client. `undefined` → resolveTelegramApi() (no-op when the
   * bot token is unset); pass a fake in tests, or null to force the no-op path.
   */
  telegram?: TelegramApi | null;
  env?: Record<string, string | undefined>;
  log?: (record: Record<string, unknown>) => void;
}

export interface PushAnomaliesResult {
  /** true when a live bot client was available. */
  configured: boolean;
  /** anomalies considered. */
  attempted: number;
  /** Telegram messages the bot accepted (ok:true). */
  delivered: number;
}

interface RouteTargetRow {
  channel: string;
  target: unknown;
}

/** Distinct telegram chat targets across all of a tenant's notification routes. */
async function telegramChatTargets(
  tenantId: string,
): Promise<Array<{ chatId: string | number; messageThreadId?: number }>> {
  const { eq } = drizzleOperators();
  const routes = await withTenant(tenantId, async (tx) =>
    tx
      .select({ channel: notificationRoutes.channel, target: notificationRoutes.target })
      .from(notificationRoutes)
      .where(eq(notificationRoutes.tenantId, tenantId)),
  );
  const seen = new Set<string>();
  const out: Array<{ chatId: string | number; messageThreadId?: number }> = [];
  for (const r of routes as RouteTargetRow[]) {
    if (r.channel !== "telegram") continue;
    const t = (r.target ?? {}) as { chat_id?: unknown; message_thread_id?: unknown };
    if (t.chat_id === undefined || t.chat_id === null) continue;
    const chatId = t.chat_id as string | number;
    const threadId = typeof t.message_thread_id === "number" ? t.message_thread_id : undefined;
    const dedupe = `${chatId}:${threadId ?? ""}`;
    if (seen.has(dedupe)) continue;
    seen.add(dedupe);
    out.push({ chatId, ...(threadId !== undefined ? { messageThreadId: threadId } : {}) });
  }
  return out;
}

/**
 * Push each anomaly to the owner's Telegram via their notification routes and
 * the platform bot. Best-effort and idempotency-agnostic: the nightly job is the
 * single caller and the throttle is its once-a-night cadence. No-ops cleanly
 * (logging each skipped anomaly) when the bot token is unset.
 */
export async function pushSpendAnomalies(
  anomalies: SpendAnomaly[],
  options: PushAnomaliesOptions = {},
): Promise<PushAnomaliesResult> {
  const log =
    options.log ??
    ((record: Record<string, unknown>) =>
      // eslint-disable-next-line no-console
      console.info(JSON.stringify({ level: "info", source: "billing.anomaly", ...record })));
  const api =
    options.telegram !== undefined ? options.telegram : resolveTelegramApi(options.env ?? process.env);

  if (!api) {
    for (const a of anomalies) {
      log({
        event: "spend_anomaly",
        delivered: false,
        configured: false,
        reason: "TELEGRAM_BOT_TOKEN unset — no platform bot",
        tenantId: a.tenantId,
        ratio: a.ratio,
      });
    }
    return { configured: false, attempted: anomalies.length, delivered: 0 };
  }

  let delivered = 0;
  for (const a of anomalies) {
    const targets = await telegramChatTargets(a.tenantId).catch(() => []);
    if (targets.length === 0) {
      log({ event: "spend_anomaly", delivered: false, configured: true, reason: "no_telegram_route", tenantId: a.tenantId });
      continue;
    }
    const text = spendAnomalyMessage(a);
    for (const target of targets) {
      const res = await api
        .sendMessage({
          chatId: target.chatId,
          text,
          ...(target.messageThreadId !== undefined ? { messageThreadId: target.messageThreadId } : {}),
        })
        .catch(() => ({ ok: false }));
      if (res.ok) delivered += 1;
    }
  }
  return { configured: true, attempted: anomalies.length, delivered };
}
