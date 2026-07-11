/**
 * SPEC §14.6 — the nightly data-retention sweep (the LIVE privacy policy §7 +
 * DPA §6.2 promise: "conversations and messages are hard-deleted after the
 * Controller's configured retention period, defaulting to 365 days").
 *
 * Per tenant, `settings.retention_days` (default 365) defines a rolling window.
 * A run:
 *   1. SCRUBS old orders' PII (name/phone/email/address/comment emptied) while
 *      keeping the non-personal totals for the Controller's accounting — the
 *      `items` jsonb holds only product identifiers by construction (§14.6), so
 *      it is left intact;
 *   2. HARD-DELETES conversations older than the window — messages, handoffs,
 *      conversation tags and the order-confirm tokens cascade with them (FK ON
 *      DELETE CASCADE), and any order's conversation_id set-nulls (the order
 *      survives — §11.3);
 *   3. SWEEPS end_users that have no remaining conversations (§14.6 "additionally
 *      deletes end_users rows with no remaining conversations"), guarded by the
 *      same age window so a just-created, pre-first-message profile is never
 *      reaped mid-session;
 *   4. DELETES §16.6 flywheel FAQ drafts whose last occurrence aged out of the
 *      window — the flywheel copies verbatim customer question text into
 *      faq_drafts, so a stale draft echoes messages this sweep is deleting.
 *
 * IDEMPOTENT: everything keys on a `created_at < cutoff` predicate (plus, for the
 * order scrub, an "is-not-already-null" guard), so a second run in the same
 * window touches zero rows.
 *
 * ROLE NOTE (SPEC §3 item 3): only the tenant DISCOVERY read is cross-tenant —
 * it reads ids + settings for every tenant through the BYPASSRLS ops role (the
 * same rollup-style exception the nightly reconciliation uses). Every actual
 * mutation runs inside withTenant(tenantId) on the RLS-bound app role, so a bug
 * can never delete across tenant boundaries.
 */
import { dangerouslyCrossTenantDb, withTenant } from "@chaty/db";
import { z } from "zod";
import { drizzleOperators } from "../products/operators";

/** SPEC §14.6 default retention window when a tenant has not set one. */
export const RETENTION_DEFAULT_DAYS = 365;

const MS_PER_DAY = 86_400_000;

// A tenant may tighten (or, within reason, loosen) retention, but never to 0
// (that would erase everything, including same-day traffic) and never to an
// absurd value. Anything outside the band — or missing/malformed — falls back to
// the §14.6 default.
const retentionDaysSchema = z.number().int().min(1).max(36_500);

/**
 * Resolve a tenant's retention window (days) from its `settings` jsonb. Accepts
 * a number or a numeric string under `retention_days`; anything invalid or
 * absent yields the §14.6 default of 365.
 */
export function resolveRetentionDays(settings: unknown): number {
  if (settings && typeof settings === "object" && !Array.isArray(settings)) {
    const raw = (settings as Record<string, unknown>).retention_days;
    const value =
      typeof raw === "string" && raw.trim() !== "" ? Number(raw) : raw;
    const parsed = retentionDaysSchema.safeParse(value);
    if (parsed.success) return parsed.data;
  }
  return RETENTION_DEFAULT_DAYS;
}

export interface TenantRetentionResult {
  tenantId: string;
  retentionDays: number;
  /** Orders older than the window whose PII columns were emptied (totals kept). */
  ordersScrubbed: number;
  /** Conversations hard-deleted (messages/handoffs/tags cascade with them). */
  conversationsDeleted: number;
  /** Orphan end_users (no remaining conversations, older than the window) removed. */
  endUsersDeleted: number;
  /** §16.6 flywheel FAQ drafts whose last occurrence aged out of the window. */
  faqDraftsDeleted: number;
}

/**
 * Apply the §14.6 retention window to ONE tenant inside its own withTenant
 * transaction (RLS-bound app role). Ordering matters: scrub the age-selected
 * orders first, then delete old conversations (which set-null the surviving
 * orders' conversation_id), then sweep the now-orphaned end_users. All three
 * steps commit atomically. Belt-and-suspenders `tenant_id = $` predicates ride
 * every statement on top of RLS (iron rule 4).
 */
export async function sweepTenantRetention(
  tenantId: string,
  retentionDays: number,
  now: Date = new Date(),
): Promise<TenantRetentionResult> {
  const days = retentionDaysSchema.safeParse(retentionDays).success
    ? retentionDays
    : RETENTION_DEFAULT_DAYS;
  const cutoff = new Date(now.getTime() - days * MS_PER_DAY).toISOString();
  const { sql } = drizzleOperators();

  return withTenant(tenantId, async (tx) => {
    // 1. Scrub PII from orders older than the window — keep total/currency/items
    //    (accounting data; `items` is product identifiers only). The IS NOT NULL
    //    guard makes a repeat run a clean no-op.
    const scrub = await tx.execute(sql`
      update orders
         set customer_name = null,
             phone = null,
             email = null,
             address = null,
             comment = null
       where tenant_id = ${tenantId}
         and created_at < ${cutoff}::timestamptz
         and (customer_name is not null
              or phone is not null
              or email is not null
              or address is not null
              or comment is not null)`);

    // 2. Hard-delete conversations older than the window. messages, handoffs,
    //    conversation_tags and order_confirm_tokens cascade; orders keep their
    //    row with conversation_id set null.
    const conversations = await tx.execute(sql`
      delete from conversations
       where tenant_id = ${tenantId}
         and created_at < ${cutoff}::timestamptz`);

    // 3. Sweep end_users with no remaining conversations. The created_at gate
    //    protects a freshly-minted profile whose first conversation has not been
    //    persisted yet; any genuinely-orphaned profile (all its conversations
    //    aged out in step 2) is necessarily older than its oldest conversation,
    //    so this never spares a profile that should be reaped.
    const endUsers = await tx.execute(sql`
      delete from end_users e
       where e.tenant_id = ${tenantId}
         and e.created_at < ${cutoff}::timestamptz
         and not exists (
           select 1 from conversations c where c.end_user_id = e.id
         )`);

    // 4. Delete §16.6 flywheel FAQ drafts whose evidentiary basis has aged out.
    //    The flywheel copies VERBATIM customer question text into faq_drafts
    //    (question / question_display / examples), so a draft whose most recent
    //    occurrence predates the window echoes messages this same sweep is
    //    hard-deleting — it must go too, or the PII survives the retention
    //    promise. Gate on the last occurrence (last_asked_at), falling back to
    //    created_at when a draft has no recorded ask time. IDEMPOTENT: a repeat
    //    run in the same window re-selects zero rows.
    const faqDrafts = await tx.execute(sql`
      delete from faq_drafts
       where tenant_id = ${tenantId}
         and coalesce(last_asked_at, created_at) < ${cutoff}::timestamptz`);

    return {
      tenantId,
      retentionDays: days,
      ordersScrubbed: scrub.rowCount ?? 0,
      conversationsDeleted: conversations.rowCount ?? 0,
      endUsersDeleted: endUsers.rowCount ?? 0,
      faqDraftsDeleted: faqDrafts.rowCount ?? 0,
    };
  });
}

export interface RetentionSweepResult {
  /** Tenants visited this run. */
  tenantsProcessed: number;
  ordersScrubbed: number;
  conversationsDeleted: number;
  endUsersDeleted: number;
  faqDraftsDeleted: number;
  durationMs: number;
}

const limitSchema = z.number().int().positive().max(100_000).optional();

/**
 * Worker-cron sweep (SPEC §14.6): apply each tenant's retention window. Safe to
 * run nightly and idempotent within a window.
 *
 * DISCOVERY (ids + settings only) uses the BYPASSRLS ops role — genuinely
 * cross-tenant, no tenant business data read across boundaries. Each tenant's
 * mutations then run inside its own withTenant via sweepTenantRetention. `limit`
 * caps how many tenants a single run visits (for chunked sweeps / tests).
 */
export async function runRetentionSweep(
  opts: { now?: Date; limit?: number } = {},
): Promise<RetentionSweepResult> {
  const now = opts.now ?? new Date();
  const limit = limitSchema.parse(opts.limit);
  const startedAt = performance.now();
  const { sql } = drizzleOperators();

  const base = sql`select id::text as id, settings from tenants order by created_at asc`;
  const query = limit === undefined ? base : sql`${base} limit ${limit}`;
  const res = await dangerouslyCrossTenantDb().execute(query);
  const rows = res.rows as Array<{ id: string; settings: unknown }>;

  let ordersScrubbed = 0;
  let conversationsDeleted = 0;
  let endUsersDeleted = 0;
  let faqDraftsDeleted = 0;
  for (const row of rows) {
    const days = resolveRetentionDays(row.settings);
    const result = await sweepTenantRetention(row.id, days, now);
    ordersScrubbed += result.ordersScrubbed;
    conversationsDeleted += result.conversationsDeleted;
    endUsersDeleted += result.endUsersDeleted;
    faqDraftsDeleted += result.faqDraftsDeleted;
  }

  return {
    tenantsProcessed: rows.length,
    ordersScrubbed,
    conversationsDeleted,
    endUsersDeleted,
    faqDraftsDeleted,
    durationMs: Math.round(performance.now() - startedAt),
  };
}
