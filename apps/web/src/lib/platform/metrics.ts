/**
 * Platform owner analytics (SPEC §14.7 + §15.4): per-tenant usage, margin,
 * churn flag, and the anomaly feed.
 *
 * Data sources (reuse what already exists — the brief): reply cost and
 * credit_ledger (credit revenue). Reply cost PREFERS the reconciled daily rollup
 * tenant_daily.cost_usd (leg-2 true per-tenant LiteLLM spend, §5.6/§14.7) and
 * falls back per-day to the granular messages.cost_usd (the reply-path estimate)
 * for any not-yet-reconciled day (notably today). No live LiteLLM coupling is
 * needed for the console — reconcile.ts materializes tenant_daily nightly.
 *
 * ROLE: the tenant LIST and the anomaly feed are genuinely cross-tenant
 * aggregates — exactly the "platform analytics" use dangerouslyCrossTenantDb()
 * (chaty_ops, BYPASSRLS) is sanctioned for (see @chaty/db). Single-tenant reads
 * (detail, deep inspection) go through withTenant(tenantId) like everything else.
 */
import { getCreditPack } from "@chaty/core";
import { drizzleOperators } from "@chaty/core";
import { dangerouslyCrossTenantDb, withTenant } from "@chaty/db";

// ---------------------------------------------------------------------------
// Tunables + pure helpers (unit-tested; no DB).
// ---------------------------------------------------------------------------

/**
 * Revenue proxy: credits are prepaid but the ledger stores only credit deltas,
 * not the USD a tenant paid (the pack→USD map isn't recoverable from a ledger
 * row). We value purchased credits at the RETAIL list rate — the starter pack's
 * per-credit price ($0.02) — so "margin" is a defensible internal estimate, not
 * an invoice. Documented as an estimate in the UI. When a real payment gateway
 * lands, swap this for actual transaction amounts.
 */
export const USD_PER_CREDIT = (() => {
  const starter = getCreditPack("starter");
  if (starter && starter.credits > 0) return starter.priceCents / 100 / starter.credits;
  return 0.02;
})();

/** §14.7: daily cost exceeding this multiple of the trailing-30-day mean is an anomaly. */
export const ANOMALY_MULTIPLIER = 5;

/**
 * §15.4 churn flag from the 14-day usage slope. A tenant is flagged when replies
 * are trending DOWN (slope below the threshold) AND they had enough recent
 * volume to make the trend meaningful (a tenant with 2 replies isn't "churning").
 * slope is replies-per-day change from an OLS fit over daily reply counts.
 */
export const CHURN_SLOPE_THRESHOLD = -0.5;
export const CHURN_MIN_REPLIES_14D = 14;

/** Value purchased credits in USD at the estimate rate above. */
export function estimateRevenueUsd(purchasedCredits: number): number {
  return purchasedCredits * USD_PER_CREDIT;
}

/** Margin = credit revenue − true reply cost (§14.7). */
export function computeMargin(revenueUsd: number, costUsd: number): number {
  return revenueUsd - costUsd;
}

/** Churn risk: downward 14-day slope with enough volume to trust it. */
export function isChurnRisk(slope14d: number | null, replies14d: number): boolean {
  if (slope14d === null || !Number.isFinite(slope14d)) return false;
  return slope14d < CHURN_SLOPE_THRESHOLD && replies14d >= CHURN_MIN_REPLIES_14D;
}

/** Anomalous when today's cost exceeds ANOMALY_MULTIPLIER × the trailing mean. */
export function isAnomalous(todayCostUsd: number, trailingMeanUsd: number | null): boolean {
  if (trailingMeanUsd === null || trailingMeanUsd <= 0) return false;
  return todayCostUsd > ANOMALY_MULTIPLIER * trailingMeanUsd;
}

// ---------------------------------------------------------------------------
// Row shapes.
// ---------------------------------------------------------------------------

export interface TenantMetrics {
  id: string;
  name: string;
  slug: string;
  /** The tenant's subscription plan (tenants.plan — trial|starter|pro, §11.5). */
  plan: string | null;
  creditBalance: number;
  agentPaused: boolean;
  creditsPurchased: number;
  creditsUsed: number;
  /** Lifetime true reply cost (non-playground). */
  costUsd: number;
  /** Last-30-day true reply cost. */
  costUsd30d: number;
  replies30d: number;
  replies14d: number;
  slope14d: number | null;
  /** Estimated lifetime credit revenue (see USD_PER_CREDIT). */
  revenueUsd: number;
  /** revenueUsd − costUsd (lifetime). */
  marginUsd: number;
  churnRisk: boolean;
}

type MetricsSqlRow = {
  id: string;
  name: string;
  slug: string;
  settings: unknown;
  plan: string | null;
  credit_balance: number | string;
  agent_paused: boolean;
  replies_30d: number | string;
  replies_14d: number | string;
  cost_30d: number | string;
  cost_life: number | string;
  purchased: number | string;
  used: number | string;
  slope_14d: number | string | null;
};

function planOf(settings: unknown): string | null {
  if (settings && typeof settings === "object" && "plan" in settings) {
    const p = (settings as { plan?: unknown }).plan;
    if (typeof p === "string" && p.trim() !== "") return p;
  }
  return null;
}

function toMetrics(r: MetricsSqlRow): TenantMetrics {
  const creditsPurchased = Number(r.purchased ?? 0);
  const costUsd = Number(r.cost_life ?? 0);
  const revenueUsd = estimateRevenueUsd(creditsPurchased);
  const replies14d = Number(r.replies_14d ?? 0);
  const slope14d = r.slope_14d === null || r.slope_14d === undefined ? null : Number(r.slope_14d);
  return {
    id: r.id,
    name: r.name,
    slug: r.slug,
    plan: r.plan ?? planOf(r.settings),
    creditBalance: Number(r.credit_balance ?? 0),
    agentPaused: Boolean(r.agent_paused),
    creditsPurchased,
    creditsUsed: Number(r.used ?? 0),
    costUsd,
    costUsd30d: Number(r.cost_30d ?? 0),
    replies30d: Number(r.replies_30d ?? 0),
    replies14d,
    slope14d,
    revenueUsd,
    marginUsd: computeMargin(revenueUsd, costUsd),
    churnRisk: isChurnRisk(slope14d, replies14d),
  };
}

/**
 * The per-tenant metrics SELECT. Scope is either the full tenants set (list) or
 * a single-id filter (detail); everything else is identical so the two paths can
 * never drift.
 */
function metricsQuery(tenantId?: string) {
  const { sql } = drizzleOperators();
  const scope = tenantId ? sql`t.id = ${tenantId}` : sql`true`;
  return sql`
    select
      t.id, t.name, t.slug, t.settings, t.plan, t.credit_balance, t.agent_paused,
      coalesce(msg.replies_30d, 0)  as replies_30d,
      coalesce(msg.replies_14d, 0)  as replies_14d,
      coalesce(cost.cost_30d, 0)    as cost_30d,
      coalesce(cost.cost_life, 0)   as cost_life,
      coalesce(led.purchased, 0)    as purchased,
      coalesce(led.used, 0)         as used,
      slope.slope_14d               as slope_14d
    from tenants t
    left join lateral (
      select
        count(*) filter (where m.created_at >= now() - interval '30 days') as replies_30d,
        count(*) filter (where m.created_at >= now() - interval '14 days') as replies_14d
      from messages m
      where m.tenant_id = t.id and m.role = 'assistant' and m.is_playground = false
    ) msg on true
    -- True reply cost (§14.7 margin): per UTC day PREFER the reconciled
    -- tenant_daily.cost_usd (leg-2 LiteLLM spend), fall back to the granular
    -- messages.cost_usd sum for any not-yet-reconciled day (e.g. today). A full
    -- outer join yields one row per day from either source; coalesce prefers the
    -- reconciled figure. cost_life = all days; cost_30d = last 30 UTC days.
    left join lateral (
      select
        coalesce(sum(pd.cost) filter (
          where pd.day > (now() at time zone 'UTC')::date - 30
        ), 0) as cost_30d,
        coalesce(sum(pd.cost), 0) as cost_life
      from (
        select
          coalesce(tdd.day, mm.day)          as day,
          coalesce(tdd.cost_usd, mm.cost)    as cost
        from (
          select (m.created_at at time zone 'UTC')::date as day, sum(m.cost_usd) as cost
          from messages m
          where m.tenant_id = t.id and m.role = 'assistant'
            and m.is_playground = false and m.cost_usd is not null
          group by 1
        ) mm
        full outer join (
          select td.day, td.cost_usd
          from tenant_daily td
          where td.tenant_id = t.id
        ) tdd on tdd.day = mm.day
      ) pd
    ) cost on true
    left join lateral (
      select
        coalesce(sum(cl.delta) filter (where cl.reason = 'purchase' and cl.delta > 0), 0) as purchased,
        coalesce(-sum(cl.delta) filter (where cl.reason = 'ai_reply'), 0) as used
      from credit_ledger cl
      where cl.tenant_id = t.id
    ) led on true
    left join lateral (
      select regr_slope(d.cnt, d.day_num) as slope_14d
      from (
        select
          floor(extract(epoch from date_trunc('day', m.created_at)) / 86400) as day_num,
          count(*) as cnt
        from messages m
        where m.tenant_id = t.id and m.role = 'assistant' and m.is_playground = false
          and m.created_at >= now() - interval '14 days'
        group by 1
      ) d
    ) slope on true
    where ${scope}
    order by cost_life desc, t.created_at desc
  `;
}

/**
 * Every tenant's metrics for the console table. Cross-tenant aggregate → ops
 * pool (the sanctioned platform-analytics path). Callers must have passed
 * requirePlatformAdmin already.
 */
export async function listTenantMetrics(): Promise<TenantMetrics[]> {
  const res = await dangerouslyCrossTenantDb().execute<MetricsSqlRow>(metricsQuery());
  return (res.rows as MetricsSqlRow[]).map(toMetrics);
}

/**
 * One tenant's metrics for the detail page. Runs under withTenant so the
 * message/ledger aggregates are RLS-scoped to that tenant; returns null when the
 * id is unknown.
 */
export async function getTenantMetrics(tenantId: string): Promise<TenantMetrics | null> {
  const res = await withTenant(tenantId, (tx) =>
    tx.execute<MetricsSqlRow>(metricsQuery(tenantId)),
  );
  const row = (res.rows as MetricsSqlRow[])[0];
  return row ? toMetrics(row) : null;
}

// ---------------------------------------------------------------------------
// Anomaly feed (§14.7).
// ---------------------------------------------------------------------------

export interface AnomalyRow {
  tenantId: string;
  tenantName: string;
  todayCostUsd: number;
  trailingMeanUsd: number;
  /** todayCostUsd / trailingMeanUsd — how far past the mean. */
  ratio: number;
}

type AnomalySqlRow = {
  tenant_id: string;
  tenant_name: string;
  today_cost: number | string;
  mean_prev: number | string;
};

/**
 * Tenants whose most-recent-day cost exceeds ANOMALY_MULTIPLIER × their
 * trailing-30-day mean daily cost (§14.7 — "catch abuse or a runaway loop before
 * the LiteLLM budget cap does"). Cross-tenant → ops pool.
 *
 * Per (tenant, UTC day) the cost PREFERS the reconciled tenant_daily.cost_usd
 * (leg-2 true LiteLLM spend) and falls back to the granular messages.cost_usd sum
 * for any not-yet-reconciled day (notably today). Day buckets are UTC calendar
 * days to line up with tenant_daily.day.
 */
export async function listAnomalies(): Promise<AnomalyRow[]> {
  const { sql } = drizzleOperators();
  const res = await dangerouslyCrossTenantDb().execute<AnomalySqlRow>(sql`
    with msg_daily as (
      select
        m.tenant_id,
        (m.created_at at time zone 'UTC')::date as day,
        sum(m.cost_usd) as cost
      from messages m
      where m.is_playground = false and m.cost_usd is not null
        and (m.created_at at time zone 'UTC')::date > (now() at time zone 'UTC')::date - 31
      group by 1, 2
    ),
    td_daily as (
      select td.tenant_id, td.day, td.cost_usd as cost
      from tenant_daily td
      where td.day > (now() at time zone 'UTC')::date - 31
    ),
    daily as (
      select
        coalesce(td.tenant_id, mm.tenant_id) as tenant_id,
        coalesce(td.day, mm.day)             as day,
        coalesce(td.cost, mm.cost, 0)        as cost
      from msg_daily mm
      full outer join td_daily td
        on td.tenant_id = mm.tenant_id and td.day = mm.day
    ),
    agg as (
      select
        d.tenant_id,
        coalesce(sum(d.cost) filter (where d.day = (now() at time zone 'UTC')::date), 0) as today_cost,
        avg(d.cost) filter (
          where d.day <  (now() at time zone 'UTC')::date
            and d.day >= (now() at time zone 'UTC')::date - 30
        ) as mean_prev
      from daily d
      group by d.tenant_id
    )
    select a.tenant_id, t.name as tenant_name, a.today_cost, a.mean_prev
    from agg a
    join tenants t on t.id = a.tenant_id
    where a.mean_prev is not null and a.mean_prev > 0
      and a.today_cost > ${ANOMALY_MULTIPLIER} * a.mean_prev
    order by (a.today_cost / a.mean_prev) desc
  `);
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
// Model cost mix (§14.7 — "model cost mix" owner analytic).
// ---------------------------------------------------------------------------

/**
 * The platform default model (DEFAULT_MODEL, §5.4/§16.7) — the bucket for a
 * tenant that hasn't overridden settings.model. Matches resolveModel's
 * unknown→default fallback so an unset/blank model attributes to the default.
 */
export const DEFAULT_MODEL_LABEL = process.env.DEFAULT_MODEL || "gpt-4o-mini";

export interface ModelCostMixRow {
  /** The model replies were attributed to (tenant's settings.model, or default). */
  model: string;
  replies: number;
  /** true reply cost over the window (numeric, USD). */
  costUsd: number;
  /** costUsd / total window cost, 0..1 (0 when the window has no cost). */
  costShare: number;
}

/**
 * Cost distribution across models over the last `days` (§14.7 "model cost mix").
 * messages carries no per-row model, so each tenant's assistant-reply cost is
 * attributed to its CONFIGURED model (settings.model, unknown/blank → the
 * platform default) — a defensible estimate for the console, not per-request
 * truth (a tenant that switched models re-attributes its history). Cross-tenant
 * aggregate → ops pool; is_playground excluded (§14.2).
 */
export async function listModelCostMix(days = 30): Promise<ModelCostMixRow[]> {
  const { sql } = drizzleOperators();
  const res = await dangerouslyCrossTenantDb().execute<{
    model: string;
    replies: number | string;
    cost_usd: number | string;
  }>(sql`
    select
      coalesce(nullif(t.settings->>'model', ''), ${DEFAULT_MODEL_LABEL}) as model,
      count(*) filter (where m.role = 'assistant')::int as replies,
      coalesce(sum(m.cost_usd), 0) as cost_usd
    from tenants t
    join messages m on m.tenant_id = t.id
    where m.role = 'assistant' and m.is_playground = false
      and m.created_at >= now() - (${days} * interval '1 day')
    group by 1
    order by cost_usd desc, replies desc
  `);
  const rows = res.rows as Array<{ model: string; replies: number | string; cost_usd: number | string }>;
  const total = rows.reduce((s, r) => s + Number(r.cost_usd ?? 0), 0);
  return rows.map((r) => {
    const costUsd = Number(r.cost_usd ?? 0);
    return {
      model: r.model,
      replies: Number(r.replies ?? 0),
      costUsd,
      costShare: total > 0 ? costUsd / total : 0,
    };
  });
}

// ---------------------------------------------------------------------------
// Deep tenant inspection — PII. Caller MUST gate on an active impersonation
// bound to this exact tenant before rendering any of this (impersonation.ts).
// ---------------------------------------------------------------------------

export interface InspectionConversation {
  id: string;
  status: string;
  channel: string;
  createdAt: string;
  lastMessageAt: string | null;
  lastMessagePreview: string | null;
  customerName: string | null;
  customerEmail: string | null;
}

export interface TenantInspection {
  recentConversations: InspectionConversation[];
  businessFactsCount: number;
  productCount: number;
  documentCount: number;
}

type ConvSqlRow = {
  id: string;
  status: string;
  channel: string;
  created_at: string | Date;
  last_at: string | Date | null;
  last_content: string | null;
  customer_name: string | null;
  customer_email: string | null;
};

function iso(value: string | Date | null | undefined): string | null {
  if (value == null) return null;
  return value instanceof Date ? value.toISOString() : String(value);
}

function preview(content: string | null): string | null {
  if (content == null) return null;
  const flat = content.replace(/\s+/g, " ").trim();
  if (flat === "") return null;
  return flat.length > 140 ? `${flat.slice(0, 139)}…` : flat;
}

/**
 * The impersonation-gated deep read: recent real conversations (with the last
 * line + customer contact) plus a few catalog counts. withTenant(tenantId) —
 * RLS-scoped to the impersonated tenant. Excludes playground traffic.
 */
export async function getTenantInspection(tenantId: string): Promise<TenantInspection> {
  const { sql } = drizzleOperators();
  return withTenant(tenantId, async (tx) => {
    const convRes = await tx.execute<ConvSqlRow>(sql`
      select
        c.id, c.status, c.channel, c.created_at,
        e.name as customer_name, e.email as customer_email,
        lm.content as last_content, lm.created_at as last_at
      from conversations c
      left join end_users e on e.id = c.end_user_id and e.tenant_id = ${tenantId}
      left join lateral (
        select m.content, m.created_at
        from messages m
        where m.conversation_id = c.id and m.tenant_id = ${tenantId}
        order by m.seq desc
        limit 1
      ) lm on true
      where c.tenant_id = ${tenantId} and c.channel <> 'playground'
      order by coalesce(lm.created_at, c.created_at) desc
      limit 10
    `);

    const counts = await tx.execute<{
      facts: number | string;
      products: number | string;
      documents: number | string;
    }>(sql`
      select
        (select count(*) from business_facts where tenant_id = ${tenantId}) as facts,
        (select count(*) from products where tenant_id = ${tenantId}) as products,
        (select count(*) from documents where tenant_id = ${tenantId}) as documents
    `);
    const c = counts.rows[0];

    return {
      recentConversations: (convRes.rows as ConvSqlRow[]).map((r) => ({
        id: r.id,
        status: r.status,
        channel: r.channel,
        createdAt: iso(r.created_at)!,
        lastMessageAt: iso(r.last_at),
        lastMessagePreview: preview(r.last_content),
        customerName: r.customer_name,
        customerEmail: r.customer_email,
      })),
      businessFactsCount: Number(c?.facts ?? 0),
      productCount: Number(c?.products ?? 0),
      documentCount: Number(c?.documents ?? 0),
    };
  });
}
