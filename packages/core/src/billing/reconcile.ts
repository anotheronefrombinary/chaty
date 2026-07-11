/**
 * Nightly reconciliation leg-2 + the tenant_daily rollup writer
 * (SPEC §5.6 / §14.7).
 *
 * Leg-1 (worker rollup.ts) reconciles cached credit_balance against the ledger.
 * Leg-2 lives here: per tenant, the summed `messages.cost_usd` (only the main
 * completion is priced there) is reconciled against the tenant's TRUE spend from
 * LiteLLM's per-tenant `/spend/logs` — the per-reply ancillary calls (query
 * rewrite, classifier, guard regenerations, the tenant's query embeddings) ride
 * the tenant key and are invisible to `messages.cost_usd`, so margin math must
 * use the reconciled spend (§14.7). is_playground rows are excluded from the
 * per-tenant sum (§5.6): playground inference rides the internal key.
 *
 * From that reconciliation this job WRITES the tenant_daily rollup — the §14.7
 * materialized table the owner dashboard reads — with `cost_usd` sourced from
 * the reconciled (true) spend, not the under-counted messages sum. The write is
 * a sanctioned §3 cross-tenant upsert on the BYPASSRLS ops role.
 *
 * CREDENTIAL-GATED (§5.4 posture): LiteLLM is probed for reachability and each
 * key read is best-effort. When the proxy is unset or unreachable, or a tenant
 * has no key / no logs, the row falls back to the messages sum and records
 * `ancillaryRatio: null` — the rollup is still written, never blocked. The live
 * spend fetch is injectable so the whole path is unit-testable with no proxy.
 */
import { dangerouslyCrossTenantDb } from "@chaty/db";
import { drizzleOperators } from "../products/operators";

const DEFAULT_TIMEOUT_MS = 10_000;

/** UTC 'YYYY-MM-DD' for the day BEFORE `now` — the last fully-settled day. */
export function previousUtcDay(now: Date = new Date()): string {
  const base = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return new Date(base - 86_400_000).toISOString().slice(0, 10);
}

/** Structured log — NEVER logs the master or virtual key (creds, §14.6). */
function logLine(record: Record<string, unknown>): void {
  // eslint-disable-next-line no-console
  console.info(JSON.stringify({ level: "info", source: "billing.reconcile", ...record }));
}

// ---------------------------------------------------------------------------
// LiteLLM per-tenant spend client (GET /spend/logs) — sums `spend` for one day.
// ---------------------------------------------------------------------------

interface LiteLLMSpendConfig {
  baseUrl: string;
  masterKey: string;
  fetchImpl: typeof fetch;
  timeoutMs: number;
}

/** Is the proxy answering? A failed probe → skip LiteLLM for the whole run. */
async function probeLiteLLM(cfg: LiteLLMSpendConfig): Promise<boolean> {
  try {
    const res = await cfg.fetchImpl(`${cfg.baseUrl.replace(/\/+$/, "")}/health/liveliness`, {
      signal: AbortSignal.timeout(cfg.timeoutMs),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Sum a tenant key's USD spend for one UTC day from `/spend/logs`. Returns null
 * on any unreachability / non-200 / parse failure so the caller falls back to
 * the messages sum. `spend` is the per-row USD cost LiteLLM records.
 */
async function fetchKeySpendForDay(
  cfg: LiteLLMSpendConfig,
  key: string,
  day: string,
): Promise<number | null> {
  const url = `${cfg.baseUrl.replace(/\/+$/, "")}/spend/logs?api_key=${encodeURIComponent(key)}&start_date=${day}&end_date=${day}`;
  try {
    const res = await cfg.fetchImpl(url, {
      headers: { authorization: `Bearer ${cfg.masterKey}` },
      signal: AbortSignal.timeout(cfg.timeoutMs),
    });
    if (!res.ok) return null;
    const json: unknown = await res.json();
    const rows = Array.isArray(json)
      ? json
      : Array.isArray((json as { data?: unknown })?.data)
        ? (json as { data: unknown[] }).data
        : null;
    if (!rows) return null;
    let sum = 0;
    for (const r of rows) {
      const spend = Number((r as { spend?: unknown })?.spend);
      if (Number.isFinite(spend)) sum += spend;
    }
    return sum;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Rollup
// ---------------------------------------------------------------------------

/** The kind of spend source a row's cost_usd was sourced from. */
export type ReconcileSource = "litellm" | "messages";

export interface TenantDailyReconRow {
  tenantId: string;
  /** UTC YYYY-MM-DD. */
  day: string;
  replies: number;
  inputTokens: number;
  outputTokens: number;
  /** summed messages.cost_usd (leg-2 left side) — numeric string. */
  messagesCostUsd: string;
  /** true per-tenant LiteLLM spend for the day, or null when unavailable. */
  litellmSpendUsd: string | null;
  /** cost_usd actually written to tenant_daily (reconciled spend). */
  reconciledCostUsd: string;
  /** litellmSpend / messagesCost when both are positive — the §14.7 ancillary ratio. */
  ancillaryRatio: number | null;
  creditsUsed: number;
  creditsPurchased: number;
  source: ReconcileSource;
}

export interface ReconcileTenantDailyOptions {
  /** UTC YYYY-MM-DD to roll up; defaults to the previous (settled) UTC day. */
  day?: string;
  now?: Date;
  /** Scope to specific tenants (tests / targeted backfill). Default: all active tenants. */
  tenantIds?: string[];
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /**
   * Injectable true-spend source (tests). Returns the tenant key's USD spend for
   * `day`, or null when unavailable. When provided, the live LiteLLM client and
   * its reachability probe are bypassed.
   */
  spendForTenantDay?: (input: {
    tenantId: string;
    litellmKey: string | null;
    day: string;
  }) => Promise<number | null>;
}

export interface ReconcileTenantDailyResult {
  day: string;
  tenantsWritten: number;
  /** true when the live proxy was reachable (or an injected spend source was used). */
  litellmAvailable: boolean;
  rows: TenantDailyReconRow[];
}

type ActivitySqlRow = {
  tenant_id: string;
  litellm_key: string | null;
  replies: number | string;
  input_tokens: number | string;
  output_tokens: number | string;
  cost_usd: string;
  credits_used: number | string;
  credits_purchased: number | string;
};

/** ancillary ratio = true spend / messages cost, when both are positive. */
export function ancillaryCostRatio(litellmSpend: number, messagesCost: number): number | null {
  if (!(litellmSpend > 0) || !(messagesCost > 0)) return null;
  return litellmSpend / messagesCost;
}

/**
 * Reconcile leg-2 for one UTC day and WRITE the tenant_daily rollup. Returns the
 * per-tenant reconciliation rows (with the ancillary-cost ratio recorded on
 * each). Cross-tenant → ops pool. Never throws for a LiteLLM miss.
 */
export async function reconcileTenantDaily(
  options: ReconcileTenantDailyOptions = {},
): Promise<ReconcileTenantDailyResult> {
  const now = options.now ?? new Date();
  const day = options.day ?? previousUtcDay(now);
  const { sql } = drizzleOperators();
  const db = dangerouslyCrossTenantDb();

  const idList =
    options.tenantIds && options.tenantIds.length > 0
      ? sql.join(
          options.tenantIds.map((id) => sql`${id}`),
          sql`, `,
        )
      : null;
  const scope = idList ? sql`and t.id::text in (${idList})` : sql``;
  const ledScope = idList ? sql`and tenant_id::text in (${idList})` : sql``;

  // One cross-tenant aggregate for the day; a tenant appears only if it had a
  // message or a ledger row that day (is_playground excluded from the sums).
  const activity = await db.execute(sql`
    with msg as (
      select tenant_id,
             count(*) filter (where role = 'assistant')::int as replies,
             coalesce(sum(input_tokens), 0)::bigint            as input_tokens,
             coalesce(sum(output_tokens), 0)::bigint           as output_tokens,
             coalesce(sum(cost_usd), 0)::numeric(12,6)         as cost_usd
        from messages
       where is_playground = false
         and (created_at at time zone 'UTC')::date = ${day}::date
         ${ledScope}
       group by tenant_id
    ),
    led as (
      select tenant_id,
             coalesce(sum(-delta) filter (where reason = 'ai_reply'), 0)::int  as credits_used,
             coalesce(sum(delta) filter (where reason = 'purchase'), 0)::int   as credits_purchased
        from credit_ledger
       where (created_at at time zone 'UTC')::date = ${day}::date
         ${ledScope}
       group by tenant_id
    )
    select t.id::text                         as tenant_id,
           t.litellm_key                      as litellm_key,
           coalesce(m.replies, 0)             as replies,
           coalesce(m.input_tokens, 0)        as input_tokens,
           coalesce(m.output_tokens, 0)       as output_tokens,
           coalesce(m.cost_usd, 0)            as cost_usd,
           coalesce(l.credits_used, 0)        as credits_used,
           coalesce(l.credits_purchased, 0)   as credits_purchased
      from tenants t
      left join msg m on m.tenant_id = t.id
      left join led l on l.tenant_id = t.id
     where (m.tenant_id is not null or l.tenant_id is not null)
       ${scope}`);

  const activityRows = activity.rows as ActivitySqlRow[];

  // Resolve the spend source: injected fn > live LiteLLM (gated + probed) > none.
  let spendSource = options.spendForTenantDay ?? null;
  let litellmAvailable = spendSource !== null;
  if (!spendSource) {
    const env = options.env ?? process.env;
    const baseUrl = env["LITELLM_BASE_URL"];
    const masterKey = env["LITELLM_MASTER_KEY"];
    if (baseUrl && masterKey && activityRows.length > 0) {
      const cfg: LiteLLMSpendConfig = {
        baseUrl,
        masterKey,
        fetchImpl: options.fetchImpl ?? globalThis.fetch,
        timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      };
      litellmAvailable = await probeLiteLLM(cfg);
      if (litellmAvailable) {
        spendSource = ({ litellmKey }) =>
          litellmKey ? fetchKeySpendForDay(cfg, litellmKey, day) : Promise.resolve(null);
      } else {
        logLine({ event: "litellm_unreachable", day, note: "leg-2 falls back to messages.cost_usd" });
      }
    }
  }

  const rows: TenantDailyReconRow[] = [];
  for (const a of activityRows) {
    const messagesCost = Number(a.cost_usd ?? 0);
    let litellmSpend: number | null = null;
    if (spendSource) {
      litellmSpend = await spendSource({
        tenantId: a.tenant_id,
        litellmKey: a.litellm_key,
        day,
      }).catch(() => null);
    }
    const useLitellm = litellmSpend !== null;
    const reconciled = useLitellm ? litellmSpend! : messagesCost;
    const ratio = useLitellm ? ancillaryCostRatio(litellmSpend!, messagesCost) : null;

    const row: TenantDailyReconRow = {
      tenantId: a.tenant_id,
      day,
      replies: Number(a.replies ?? 0),
      inputTokens: Number(a.input_tokens ?? 0),
      outputTokens: Number(a.output_tokens ?? 0),
      messagesCostUsd: messagesCost.toFixed(6),
      litellmSpendUsd: useLitellm ? litellmSpend!.toFixed(6) : null,
      reconciledCostUsd: reconciled.toFixed(6),
      ancillaryRatio: ratio,
      creditsUsed: Number(a.credits_used ?? 0),
      creditsPurchased: Number(a.credits_purchased ?? 0),
      source: useLitellm ? "litellm" : "messages",
    };
    rows.push(row);

    // Record the ancillary-cost ratio (§14.7) — greppable, no creds.
    logLine({
      event: "tenant_daily_reconciled",
      tenantId: row.tenantId,
      day,
      source: row.source,
      messagesCostUsd: row.messagesCostUsd,
      litellmSpendUsd: row.litellmSpendUsd,
      ancillaryRatio: row.ancillaryRatio,
    });

    // Upsert the rollup with cost_usd = reconciled spend (§14.7 write path).
    await db.execute(sql`
      insert into tenant_daily
        (tenant_id, day, replies, input_tokens, output_tokens, cost_usd, credits_used, credits_purchased)
      values
        (${row.tenantId}::uuid, ${day}::date, ${row.replies}, ${row.inputTokens}, ${row.outputTokens},
         ${row.reconciledCostUsd}::numeric, ${row.creditsUsed}, ${row.creditsPurchased})
      on conflict (tenant_id, day) do update set
        replies = excluded.replies,
        input_tokens = excluded.input_tokens,
        output_tokens = excluded.output_tokens,
        cost_usd = excluded.cost_usd,
        credits_used = excluded.credits_used,
        credits_purchased = excluded.credits_purchased`);
  }

  return { day, tenantsWritten: rows.length, litellmAvailable, rows };
}
