/**
 * Owner-facing analysis rollup (SPEC §11.4 / §14.7) — the data behind the
 * dashboard's "leads captured", "unhappy conversations", and intent mix. Built
 * from the analysis fields the idle-analysis job wrote onto `conversations`.
 *
 * Tenant-scoped through withTenant (RLS + belt-and-suspenders tenant_id).
 * Playground conversations (channel = 'playground', §14.2) are excluded — they
 * are internal test traffic, not the owner's real customers. Only conversations
 * that have actually been analyzed (analyzed_at is not null) count.
 */
import { withTenant } from "@chaty/db";
import { drizzleOperators } from "../products/operators";
import {
  ANALYSIS_SENTIMENTS,
  BUYING_INTENTS,
  type AnalysisSentiment,
} from "./types";

export interface IntentCount {
  intent: string;
  count: number;
}

export interface ProductMentionCount {
  name: string;
  count: number;
}

export interface AnalysisAnalytics {
  /** Rollup window in days (the query's lookback on conversation created_at). */
  windowDays: number;
  /** Analyzed, non-playground conversations in the window. */
  analyzedConversations: number;
  /** Conversations whose intent signals buying interest (BUYING_INTENTS). */
  leadsCaptured: number;
  /** Conversations the model labelled negative — the "unhappy" list count. */
  unhappyConversations: number;
  /** Full sentiment breakdown (keys always present, zero-filled). */
  sentiment: Record<AnalysisSentiment, number>;
  /** Intent mix, most frequent first. */
  intents: IntentCount[];
  /** Top grounded products mentioned across analyzed conversations. */
  topProducts: ProductMentionCount[];
}

const DEFAULT_WINDOW_DAYS = 30;

export interface AnalysisAnalyticsOptions {
  /** Lookback window in days (default 30). Clamped to [1, 365]. */
  days?: number;
}

/** Compute the §11.4 analysis dashboard rollup for one tenant. */
export async function getAnalysisAnalytics(
  tenantId: string,
  options: AnalysisAnalyticsOptions = {},
): Promise<AnalysisAnalytics> {
  const windowDays = Math.min(365, Math.max(1, Math.trunc(options.days ?? DEFAULT_WINDOW_DAYS)));
  const { sql } = drizzleOperators();
  // Parameterized IN-list for the lead intents, kept in sync with BUYING_INTENTS.
  const buyingList = sql.join(
    BUYING_INTENTS.map((i) => sql`${i}`),
    sql`, `,
  );

  return withTenant(tenantId, async (tx) => {
    // Aggregate: totals, sentiment split, leads, unhappy — one pass over the
    // analyzed, non-playground conversations in the window.
    const agg = await tx.execute<{
      analyzed: number;
      positive: number;
      neutral: number;
      negative: number;
      leads: number;
    }>(sql`
      select
        count(*)::int as analyzed,
        count(*) filter (where sentiment = 'positive')::int as positive,
        count(*) filter (where sentiment = 'neutral')::int as neutral,
        count(*) filter (where sentiment = 'negative')::int as negative,
        count(*) filter (where intent in (${buyingList}))::int as leads
      from conversations
      where tenant_id = ${tenantId}
        and channel <> 'playground'
        and analyzed_at is not null
        and created_at >= now() - make_interval(days => ${windowDays})`);
    const a = agg.rows[0];

    const intentRows = await tx.execute<{ intent: string; count: number }>(sql`
      select intent, count(*)::int as count
        from conversations
       where tenant_id = ${tenantId}
         and channel <> 'playground'
         and analyzed_at is not null
         and intent is not null
         and created_at >= now() - make_interval(days => ${windowDays})
       group by intent
       order by count desc, intent asc`);

    // Grounded products_mentioned is a jsonb array of {productId, name}. Guard
    // the unnest against a non-array (defensive — the writer only ever stores an array).
    const productRows = await tx.execute<{ name: string; count: number }>(sql`
      select elem->>'name' as name, count(*)::int as count
        from conversations c
        cross join lateral jsonb_array_elements(
          case when jsonb_typeof(c.products_mentioned) = 'array'
               then c.products_mentioned else '[]'::jsonb end
        ) as elem
       where c.tenant_id = ${tenantId}
         and c.channel <> 'playground'
         and c.analyzed_at is not null
         and c.created_at >= now() - make_interval(days => ${windowDays})
         and elem->>'name' is not null
         and length(trim(elem->>'name')) > 0
       group by elem->>'name'
       order by count desc, name asc
       limit 10`);

    const sentiment: Record<AnalysisSentiment, number> = {
      positive: Number(a?.positive ?? 0),
      neutral: Number(a?.neutral ?? 0),
      negative: Number(a?.negative ?? 0),
    };
    // Keep the key set exactly ANALYSIS_SENTIMENTS (compile-time guard).
    void (ANALYSIS_SENTIMENTS satisfies readonly AnalysisSentiment[]);

    return {
      windowDays,
      analyzedConversations: Number(a?.analyzed ?? 0),
      leadsCaptured: Number(a?.leads ?? 0),
      unhappyConversations: Number(a?.negative ?? 0),
      sentiment,
      intents: intentRows.rows.map((r) => ({ intent: r.intent, count: Number(r.count) })),
      topProducts: productRows.rows.map((r) => ({ name: r.name, count: Number(r.count) })),
    };
  });
}
