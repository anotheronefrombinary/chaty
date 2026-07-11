/**
 * §16.6 "I don't know is a flywheel" — the auto-FAQ-draft half.
 *
 * Every honest miss (search_knowledge returned `found:false`, or the agent
 * offered a handoff for an answer it did not have) is a knowledge gap. The
 * Overview already SHOWS these live (the conversations/insights endpoint); this
 * module turns the recurring ones into durable, actionable **FAQ drafts** the
 * owner can one-click approve into a real `faq` document — closing the loop so
 * the agent measurably improves week over week, with the OWNER (never the model)
 * as the source of truth.
 *
 * Design:
 *  - `findKnowledgeGaps` clusters the misses (same "miss" predicate as the
 *    insights endpoint: the honest-nonanswer lexicon OR a human-handoff tool
 *    call on the first assistant reply). Playground turns are excluded (§14.2).
 *  - `FaqDraftStore` is the persistence seam. The default (`dbFaqDraftStore`)
 *    upserts into the `faq_drafts` table; tests inject an in-memory store so the
 *    clustering + drafting logic is exercised with no schema dependency. The
 *    default store no-ops CLEANLY if the table is not yet migrated (dormant
 *    until the migration lands — same ethos as the credential-gated features).
 *  - `draftFaqSuggestions` (per tenant) and `draftFaqSuggestionsDue` (the
 *    nightly, self-contained cross-tenant sweep — the §3 rollup-style discovery,
 *    ids only) wire it together.
 *
 * The draft deliberately carries NO model-written answer: the docs don't answer
 * the question by definition, so any generated answer would be an ungrounded
 * guess (§16.1). The draft presents the QUESTION; the owner writes the answer.
 */
import { dangerouslyCrossTenantDb, withTenant } from "@chaty/db";
import { drizzleOperators } from "../products/operators";

// ---------------------------------------------------------------------------
// Tunables
// ---------------------------------------------------------------------------

/** Gap lookback for the nightly sweep (days). */
export const FAQ_GAP_WINDOW_DAYS = 30;
/** A tenant is scanned by the nightly sweep only if it had a miss this recently. */
export const FAQ_ACTIVITY_WINDOW_DAYS = 2;
/** Max drafts upserted per tenant per run (the top gaps by frequency). */
export const FAQ_DRAFT_LIMIT = 20;
/** Minimum times a question must have been missed to be worth a draft. */
export const FAQ_MIN_ASK_COUNT = 1;
/** How many example phrasings to keep per cluster. */
export const FAQ_MAX_EXAMPLES = 3;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type FaqDraftStatus = "pending" | "approved" | "dismissed";

/** One clustered knowledge gap (customers asked X and the docs don't answer it). */
export interface KnowledgeGap {
  /** Normalized clustering key: lower(trim(question)). */
  question: string;
  /** A readable representative phrasing to show the owner. */
  questionDisplay: string;
  /** A few distinct raw phrasings behind the cluster. */
  examples: string[];
  /** How many times it was asked-and-missed. */
  count: number;
  /** Most recent conversation the gap showed up in (deep-link target). */
  lastConversationId: string | null;
  /** ISO timestamp of the most recent occurrence. */
  lastAt: string | null;
}

/** A persisted FAQ draft (owner review queue row). */
export interface FaqDraft {
  id: string;
  question: string;
  questionDisplay: string;
  examples: string[];
  askCount: number;
  lastConversationId: string | null;
  lastAskedAt: string | null;
  status: FaqDraftStatus;
  approvedDocumentId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface FaqDraftListOptions {
  status?: FaqDraftStatus;
  limit?: number;
}

/**
 * Persistence seam for FAQ drafts. The default is `dbFaqDraftStore`
 * (`faq_drafts` table); tests inject an in-memory implementation.
 */
export interface FaqDraftStore {
  /** Upsert one draft per gap (idempotent on (tenant, normalized question)). */
  upsertDrafts(tenantId: string, gaps: KnowledgeGap[]): Promise<{ drafts: FaqDraft[] }>;
  listDrafts(tenantId: string, options?: FaqDraftListOptions): Promise<FaqDraft[]>;
  getDraft(tenantId: string, id: string): Promise<FaqDraft | null>;
  setStatus(
    tenantId: string,
    id: string,
    status: FaqDraftStatus,
    approvedDocumentId?: string | null,
  ): Promise<FaqDraft | null>;
  /**
   * Atomically transition a PENDING draft to APPROVED and return it, or null if
   * it was not pending (already approved/dismissed, missing, or foreign). The
   * single status-gated UPDATE makes the approve flow race-safe: on a concurrent
   * double-click exactly one caller wins the claim (and goes on to create the
   * one FAQ document); every loser gets null and creates nothing. The document
   * link is set afterwards via `setStatus(id, "approved", documentId)`.
   */
  claimForApproval(tenantId: string, id: string): Promise<FaqDraft | null>;
}

// ---------------------------------------------------------------------------
// Gap clustering
// ---------------------------------------------------------------------------

type GapRow = {
  question: string;
  question_display: string;
  phrasings: string[] | null;
  count: number | string;
  last_conversation_id: string | null;
  last_at: string | Date | null;
};

export interface FindKnowledgeGapsOptions {
  /** Max clusters returned (default FAQ_DRAFT_LIMIT). */
  limit?: number;
  /** Minimum occurrences to include (default FAQ_MIN_ASK_COUNT). */
  minCount?: number;
  /** Only consider misses within this many days (default: all-time). */
  sinceDays?: number;
}

function toIso(value: string | Date | null): string | null {
  if (value === null) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

/**
 * Cluster the tenant's knowledge-gap misses. A "miss" is a customer question `u`
 * whose FIRST following assistant reply `a` either matches the honest-nonanswer
 * lexicon (§16.4/§16.6 fallback wording) OR invoked the human-handoff tool.
 * Playground turns (is_playground=true, §14.2) are excluded. Runs inside
 * withTenant (RLS + belt-and-suspenders tenant_id predicate).
 */
export async function findKnowledgeGaps(
  tenantId: string,
  options: FindKnowledgeGapsOptions = {},
): Promise<KnowledgeGap[]> {
  const limit = Math.min(100, Math.max(1, Math.trunc(options.limit ?? FAQ_DRAFT_LIMIT)));
  const minCount = Math.max(1, Math.trunc(options.minCount ?? FAQ_MIN_ASK_COUNT));
  const sinceDays =
    options.sinceDays !== undefined ? Math.max(1, Math.trunc(options.sinceDays)) : null;
  const { sql } = drizzleOperators();

  return withTenant(tenantId, async (tx) => {
    const sinceClause = sinceDays
      ? sql`and u.created_at >= now() - make_interval(days => ${sinceDays})`
      : sql``;
    const res = await tx.execute<GapRow>(sql`
      select
        lower(trim(u.content)) as question,
        (array_agg(u.content order by u.created_at desc))[1] as question_display,
        array_agg(distinct u.content) as phrasings,
        count(*)::int as count,
        (array_agg(u.conversation_id order by u.seq desc))[1] as last_conversation_id,
        max(u.created_at) as last_at
      from messages u
      where u.tenant_id = ${tenantId}
        and u.role = 'user'
        and u.is_playground = false
        and u.content is not null
        and length(trim(u.content)) > 0
        ${sinceClause}
        and exists (
          select 1
          from messages a
          where a.conversation_id = u.conversation_id
            and a.tenant_id = ${tenantId}
            and a.role = 'assistant'
            and a.seq = (
              select min(a2.seq) from messages a2
              where a2.conversation_id = u.conversation_id
                and a2.tenant_id = ${tenantId}
                and a2.role = 'assistant'
                and a2.seq > u.seq
            )
            and (
              a.content ilike '%not sure%'
              or a.content ilike '%don''t have%'
              or a.content ilike '%do not have%'
              or a.content ilike '%don''t know%'
              or a.content ilike '%do not know%'
              or a.content ilike '%couldn''t find%'
              or a.content ilike '%could not find%'
              or a.content ilike '%connect you%'
              or a.content ilike '%connect with%'
              or a.content ilike '%with the team%'
              or a.content ilike '%with a human%'
              or a.content ilike '%speak to a%'
              or a.content ilike '%reach out to%'
              or a.tool_calls::text ilike '%human_handoff%'
            )
        )
      group by lower(trim(u.content))
      having count(*) >= ${minCount}
      order by count desc, max(u.created_at) desc
      limit ${limit}`);

    return res.rows.map((r): KnowledgeGap => {
      const phrasings = Array.isArray(r.phrasings)
        ? r.phrasings.filter((p): p is string => typeof p === "string" && p.trim() !== "")
        : [];
      const display = (r.question_display ?? phrasings[0] ?? r.question).trim();
      return {
        question: r.question,
        questionDisplay: display,
        examples: phrasings.slice(0, FAQ_MAX_EXAMPLES),
        count: Number(r.count ?? 0),
        lastConversationId: r.last_conversation_id,
        lastAt: toIso(r.last_at),
      };
    });
  });
}

// ---------------------------------------------------------------------------
// Default (DB) store — dormant-safe until the faq_drafts migration lands
// ---------------------------------------------------------------------------

/** Postgres "undefined_table" (42P01) — the faq_drafts migration is not applied yet. */
function isUndefinedTable(err: unknown): boolean {
  const e = err as { code?: unknown; cause?: { code?: unknown }; message?: unknown };
  if (e?.code === "42P01" || e?.cause?.code === "42P01") return true;
  return typeof e?.message === "string" && /relation .*faq_drafts.* does not exist/i.test(e.message);
}

type FaqDraftRow = {
  id: string;
  question: string;
  question_display: string;
  examples: unknown;
  ask_count: number | string;
  last_conversation_id: string | null;
  last_asked_at: string | Date | null;
  status: string;
  approved_document_id: string | null;
  created_at: string | Date;
  updated_at: string | Date;
};

const FAQ_STATUSES: readonly FaqDraftStatus[] = ["pending", "approved", "dismissed"];

function mapDraftRow(r: FaqDraftRow): FaqDraft {
  const examples = Array.isArray(r.examples)
    ? r.examples.filter((e): e is string => typeof e === "string")
    : [];
  const status = (FAQ_STATUSES as readonly string[]).includes(r.status)
    ? (r.status as FaqDraftStatus)
    : "pending";
  return {
    id: r.id,
    question: r.question,
    questionDisplay: r.question_display,
    examples,
    askCount: Number(r.ask_count ?? 0),
    lastConversationId: r.last_conversation_id,
    lastAskedAt: toIso(r.last_asked_at),
    status,
    approvedDocumentId: r.approved_document_id,
    createdAt: toIso(r.created_at) ?? new Date().toISOString(),
    updatedAt: toIso(r.updated_at) ?? new Date().toISOString(),
  };
}

export const dbFaqDraftStore: FaqDraftStore = {
  async upsertDrafts(tenantId, gaps) {
    if (gaps.length === 0) return { drafts: [] };
    const { sql } = drizzleOperators();
    try {
      return await withTenant(tenantId, async (tx) => {
        const drafts: FaqDraft[] = [];
        for (const g of gaps) {
          // Only PENDING rows are updated on conflict — a dismissed/approved gap
          // is never resurrected. New gaps insert as pending.
          const res = await tx.execute<FaqDraftRow>(sql`
            insert into faq_drafts
              (tenant_id, question, question_display, examples, ask_count,
               last_conversation_id, last_asked_at)
            values
              (${tenantId}, ${g.question}, ${g.questionDisplay},
               ${JSON.stringify(g.examples)}::jsonb, ${g.count},
               ${g.lastConversationId}, ${g.lastAt})
            on conflict (tenant_id, question) do update set
              question_display = excluded.question_display,
              examples = excluded.examples,
              ask_count = excluded.ask_count,
              last_conversation_id = excluded.last_conversation_id,
              last_asked_at = excluded.last_asked_at,
              updated_at = now()
            where faq_drafts.status = 'pending'
            returning id, question, question_display, examples, ask_count,
                      last_conversation_id, last_asked_at, status,
                      approved_document_id, created_at, updated_at`);
          const row = res.rows[0];
          if (row) drafts.push(mapDraftRow(row));
        }
        return { drafts };
      });
    } catch (err) {
      if (isUndefinedTable(err)) return { drafts: [] };
      throw err;
    }
  },

  async listDrafts(tenantId, options = {}) {
    const limit = Math.min(200, Math.max(1, Math.trunc(options.limit ?? 50)));
    const { sql } = drizzleOperators();
    try {
      return await withTenant(tenantId, async (tx) => {
        const statusClause = options.status
          ? sql`and status = ${options.status}`
          : sql``;
        const res = await tx.execute<FaqDraftRow>(sql`
          select id, question, question_display, examples, ask_count,
                 last_conversation_id, last_asked_at, status,
                 approved_document_id, created_at, updated_at
            from faq_drafts
           where tenant_id = ${tenantId}
             ${statusClause}
           order by (status = 'pending') desc, ask_count desc, last_asked_at desc nulls last
           limit ${limit}`);
        return res.rows.map(mapDraftRow);
      });
    } catch (err) {
      if (isUndefinedTable(err)) return [];
      throw err;
    }
  },

  async getDraft(tenantId, id) {
    const { sql } = drizzleOperators();
    try {
      return await withTenant(tenantId, async (tx) => {
        const res = await tx.execute<FaqDraftRow>(sql`
          select id, question, question_display, examples, ask_count,
                 last_conversation_id, last_asked_at, status,
                 approved_document_id, created_at, updated_at
            from faq_drafts
           where tenant_id = ${tenantId} and id = ${id}
           limit 1`);
        const row = res.rows[0];
        return row ? mapDraftRow(row) : null;
      });
    } catch (err) {
      if (isUndefinedTable(err)) return null;
      throw err;
    }
  },

  async setStatus(tenantId, id, status, approvedDocumentId = null) {
    const { sql } = drizzleOperators();
    try {
      return await withTenant(tenantId, async (tx) => {
        const res = await tx.execute<FaqDraftRow>(sql`
          update faq_drafts
             set status = ${status},
                 approved_document_id = ${approvedDocumentId},
                 updated_at = now()
           where tenant_id = ${tenantId} and id = ${id}
          returning id, question, question_display, examples, ask_count,
                    last_conversation_id, last_asked_at, status,
                    approved_document_id, created_at, updated_at`);
        const row = res.rows[0];
        return row ? mapDraftRow(row) : null;
      });
    } catch (err) {
      if (isUndefinedTable(err)) return null;
      throw err;
    }
  },

  async claimForApproval(tenantId, id) {
    const { sql } = drizzleOperators();
    try {
      return await withTenant(tenantId, async (tx) => {
        // Status-gated UPDATE ... WHERE status='pending' RETURNING: the row is
        // flipped to approved atomically, so two concurrent approves can never
        // both proceed — the second sees no pending row and gets null.
        const res = await tx.execute<FaqDraftRow>(sql`
          update faq_drafts
             set status = 'approved',
                 updated_at = now()
           where tenant_id = ${tenantId} and id = ${id} and status = 'pending'
          returning id, question, question_display, examples, ask_count,
                    last_conversation_id, last_asked_at, status,
                    approved_document_id, created_at, updated_at`);
        const row = res.rows[0];
        return row ? mapDraftRow(row) : null;
      });
    } catch (err) {
      if (isUndefinedTable(err)) return null;
      throw err;
    }
  },
};

// ---------------------------------------------------------------------------
// Per-tenant drafting + nightly self-contained sweep
// ---------------------------------------------------------------------------

export interface DraftFaqSuggestionsOptions extends FindKnowledgeGapsOptions {
  /** Persistence seam (default dbFaqDraftStore). */
  store?: FaqDraftStore;
  /** Precomputed gaps (skips the DB scan) — for the nightly sweep / tests. */
  gaps?: KnowledgeGap[];
}

/**
 * Find (or accept) this tenant's knowledge-gap clusters and upsert one FAQ draft
 * per cluster. Idempotent — re-running only refreshes counts on still-pending
 * drafts. Returns the drafts that were inserted/updated.
 */
export async function draftFaqSuggestions(
  tenantId: string,
  options: DraftFaqSuggestionsOptions = {},
): Promise<{ drafts: FaqDraft[] }> {
  const store = options.store ?? dbFaqDraftStore;
  const gaps =
    options.gaps ??
    (await findKnowledgeGaps(tenantId, {
      ...(options.limit !== undefined ? { limit: options.limit } : {}),
      ...(options.minCount !== undefined ? { minCount: options.minCount } : {}),
      ...(options.sinceDays !== undefined ? { sinceDays: options.sinceDays } : {}),
    }));
  if (gaps.length === 0) return { drafts: [] };
  return store.upsertDrafts(tenantId, gaps);
}

/** Minimal cross-tenant discovery surface — injectable so tests need no ops role. */
export interface FlywheelSweepDb {
  execute(query: string): Promise<{ rows: unknown[] }>;
}

export interface DraftFaqSuggestionsDueResult {
  tenantsProcessed: number;
  draftsUpserted: number;
}

/**
 * Discovery query (§3 rollup-style, ids only): tenants that had at least one
 * non-playground customer message within FAQ_ACTIVITY_WINDOW_DAYS. No content or
 * PII crosses the tenant boundary — the per-tenant drafting then runs through
 * withTenant like every other job.
 */
const DISCOVERY_SQL = `
  select distinct m.tenant_id::text as tenant_id
    from messages m
   where m.is_playground = false
     and m.role = 'user'
     and m.created_at >= now() - interval '${FAQ_ACTIVITY_WINDOW_DAYS} days'
`;

const discoveryRowSchema = /* lightweight — ids only */ {
  parse(raw: unknown): { tenant_id: string } {
    const r = raw as { tenant_id?: unknown };
    if (typeof r?.tenant_id !== "string") {
      throw new Error("faq flywheel discovery: row missing tenant_id");
    }
    return { tenant_id: r.tenant_id };
  },
};

/**
 * The nightly self-contained sweep (SPEC §16.6): discover recently-active
 * tenants and draft their knowledge-gap FAQs. Mirrors grantAllowancesDue — the
 * job handler calls this directly; no fan-out enqueuer to wire.
 */
export async function draftFaqSuggestionsDue(
  options: {
    store?: FaqDraftStore;
    db?: FlywheelSweepDb;
  } = {},
): Promise<DraftFaqSuggestionsDueResult> {
  const store = options.store ?? dbFaqDraftStore;
  const db = options.db ?? dangerouslyCrossTenantDb();

  // ROLE NOTE (SPEC §3 item 3): genuinely cross-tenant discovery — ids only.
  let rows: unknown[];
  try {
    const res = await db.execute(DISCOVERY_SQL);
    rows = res.rows;
  } catch (err) {
    if (isUndefinedTable(err)) return { tenantsProcessed: 0, draftsUpserted: 0 };
    throw err;
  }

  let tenantsProcessed = 0;
  let draftsUpserted = 0;
  for (const raw of rows) {
    const { tenant_id } = discoveryRowSchema.parse(raw);
    const { drafts } = await draftFaqSuggestions(tenant_id, {
      store,
      sinceDays: FAQ_GAP_WINDOW_DAYS,
      limit: FAQ_DRAFT_LIMIT,
    });
    tenantsProcessed++;
    draftsUpserted += drafts.length;
  }
  return { tenantsProcessed, draftsUpserted };
}
