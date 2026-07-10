/**
 * Usage analytics for the §6 endpoint (GET /api/admin/usage) and the §14.7
 * daily rollup — built from `messages` + `credit_ledger`.
 *
 * All reads are tenant-scoped through withTenant (RLS-bound). `is_playground`
 * rows are excluded from client-facing counts (§14.2): their inference rides the
 * internal key, so they are not the tenant's real traffic. Money stays a
 * numeric string end-to-end (§3) — no float arithmetic on cost.
 */
import { withTenant } from "@chaty/db";
import { drizzleOperators } from "../products/operators";

export interface DayReplies {
  /** UTC calendar day, YYYY-MM-DD. */
  day: string;
  replies: number;
}

export interface TopQuestion {
  question: string;
  count: number;
}

export interface UsageSummary {
  /** Cached credit balance (tenants.credit_balance). */
  balance: number;
  /** Exactly 30 entries, oldest→newest, zero-filled — the §6 "replies/day". */
  repliesByDay: DayReplies[];
  /** Lifetime credits purchased (sum of purchase deltas). */
  creditsPurchased: number;
  /** Lifetime credits consumed by AI replies (sum of |ai_reply deltas|). */
  creditsUsed: number;
  /** Up to 10 most-frequent customer questions (§6 "top questions"). */
  topQuestions: TopQuestion[];
}

/** UTC YYYY-MM-DD strings for the last 30 days, oldest→newest (today last). */
function last30DaysUtc(now: Date = new Date()): string[] {
  const base = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const days: string[] = [];
  for (let i = 29; i >= 0; i--) {
    days.push(new Date(base - i * 86_400_000).toISOString().slice(0, 10));
  }
  return days;
}

/**
 * The §6 usage summary: balance, 30-day replies chart, lifetime credits, and
 * top questions. One withTenant transaction; RLS scopes every read.
 */
export async function getUsage(tenantId: string): Promise<UsageSummary> {
  const { sql } = drizzleOperators();
  return withTenant(tenantId, async (tx) => {
    const balanceRes = await tx.execute(sql`
      select credit_balance from tenants where id = ${tenantId}`);
    const balance = Number(
      (balanceRes.rows[0] as { credit_balance: number | string } | undefined)?.credit_balance ?? 0,
    );

    // Replies per UTC day over the last 30 days (assistant, non-playground).
    const perDay = await tx.execute(sql`
      select to_char((created_at at time zone 'UTC')::date, 'YYYY-MM-DD') as day,
             count(*)::int as replies
        from messages
       where tenant_id = ${tenantId}
         and role = 'assistant'
         and is_playground = false
         and created_at >= ((now() at time zone 'UTC')::date - interval '29 days')
       group by 1`);
    const counts = new Map<string, number>();
    for (const row of perDay.rows as Array<{ day: string; replies: number }>) {
      counts.set(row.day, Number(row.replies));
    }
    const repliesByDay = last30DaysUtc().map((day) => ({ day, replies: counts.get(day) ?? 0 }));

    const ledger = await tx.execute(sql`
      select
        coalesce(sum(delta) filter (where reason = 'purchase'), 0)::int as credits_purchased,
        coalesce(sum(-delta) filter (where reason = 'ai_reply'), 0)::int as credits_used
      from credit_ledger where tenant_id = ${tenantId}`);
    const ledgerRow = ledger.rows[0] as
      | { credits_purchased: number | string; credits_used: number | string }
      | undefined;
    const creditsPurchased = Number(ledgerRow?.credits_purchased ?? 0);
    const creditsUsed = Number(ledgerRow?.credits_used ?? 0);

    const top = await tx.execute(sql`
      select trim(content) as question, count(*)::int as count
        from messages
       where tenant_id = ${tenantId}
         and role = 'user'
         and is_playground = false
         and content is not null
         and length(trim(content)) > 0
       group by trim(content)
       order by count desc, question asc
       limit 10`);
    const topQuestions = (top.rows as Array<{ question: string; count: number }>).map((r) => ({
      question: r.question,
      count: Number(r.count),
    }));

    return { balance, repliesByDay, creditsPurchased, creditsUsed, topQuestions };
  });
}

export interface DailyRollup {
  tenantId: string;
  /** UTC calendar day, YYYY-MM-DD. */
  day: string;
  replies: number;
  inputTokens: number;
  outputTokens: number;
  /** Summed messages.cost_usd — numeric string (money, never a float). */
  costUsd: string;
  creditsUsed: number;
  creditsPurchased: number;
}

/**
 * Compute one tenant-day rollup (SPEC §14.7 tenant_daily shape) from messages +
 * credit_ledger. Returns the row; it does NOT persist — the `tenant_daily`
 * table + BYPASSRLS nightly writer land with the owner-analytics track. Exposed
 * now so the aggregation (and its is_playground exclusion) is defined and
 * tested where the domain lives.
 */
export async function recordUsageRollup(
  tenantId: string,
  day: string = new Date().toISOString().slice(0, 10),
): Promise<DailyRollup> {
  const { sql } = drizzleOperators();
  return withTenant(tenantId, async (tx) => {
    const msg = await tx.execute(sql`
      select
        count(*) filter (where role = 'assistant')::int as replies,
        coalesce(sum(input_tokens), 0)::bigint as input_tokens,
        coalesce(sum(output_tokens), 0)::bigint as output_tokens,
        coalesce(sum(cost_usd), 0)::numeric(12,6) as cost_usd
      from messages
      where tenant_id = ${tenantId}
        and is_playground = false
        and (created_at at time zone 'UTC')::date = ${day}::date`);
    const m = msg.rows[0] as
      | { replies: number | string; input_tokens: number | string; output_tokens: number | string; cost_usd: string }
      | undefined;

    const led = await tx.execute(sql`
      select
        coalesce(sum(-delta) filter (where reason = 'ai_reply'), 0)::int as credits_used,
        coalesce(sum(delta) filter (where reason = 'purchase'), 0)::int as credits_purchased
      from credit_ledger
      where tenant_id = ${tenantId}
        and (created_at at time zone 'UTC')::date = ${day}::date`);
    const l = led.rows[0] as
      | { credits_used: number | string; credits_purchased: number | string }
      | undefined;

    return {
      tenantId,
      day,
      replies: Number(m?.replies ?? 0),
      inputTokens: Number(m?.input_tokens ?? 0),
      outputTokens: Number(m?.output_tokens ?? 0),
      costUsd: String(m?.cost_usd ?? "0"),
      creditsUsed: Number(l?.credits_used ?? 0),
      creditsPurchased: Number(l?.credits_purchased ?? 0),
    };
  });
}
