/**
 * 12-month FIFO credit expiry (SPEC §5.7).
 *
 * Monthly job: "reconstruct FIFO consumption from the ordered ledger, write
 * reason='expiry' rows for credits older than the 12-month ToS window, decrement
 * the cached balance in the same transaction."
 *
 * FIFO reconstruction (pure, in computeFifoExpiry): every positive delta
 * (purchase / allowance-adjustment / refund) is a dated LOT of credits; every
 * negative delta (ai_reply consumption, and prior expiry rows) draws down the
 * OLDEST lots first. After replaying the whole ordered ledger, the credits still
 * sitting in lots older than `now − 12 months` are the ones that have out-lived
 * the ToS window and expire. Because prior expiry rows are themselves negative
 * deltas, re-running consumes the already-expired lots first — so each run only
 * ever expires the newly-aged remainder.
 *
 * Idempotency (per period): the expiry row carries ref='expiry:YYYY-MM'. Before
 * computing, the tenant path checks for an existing row with that ref and no-ops
 * if present, so at most one expiry settlement is written per calendar month
 * even if the monthly job is retried or double-scheduled.
 *
 * The check-then-insert is made atomic ACROSS sessions by a per-(tenant, period)
 * `pg_advisory_xact_lock` taken first thing in the transaction: a manual run
 * racing the monthly cron (they do NOT share the queue's concurrency-1 singleton)
 * blocks until the first commits, then sees that first run's committed expiry row
 * and no-ops — so credits can never be double-expired. (A partial unique index
 * `unique (tenant_id, ref) where reason='expiry'` + `ON CONFLICT DO NOTHING` is
 * the belt-and-suspenders durable form; FLAGGED for the migration agent since it
 * needs a migration this agent may not generate.)
 *
 * Money is integer credits (§3); the ledger is the source of truth and the
 * cached tenants.credit_balance moves in lock-step in the SAME transaction, so a
 * crash can never expire credits in the ledger while leaving the cache high.
 */
import { getAppDb, withTenant } from "@chaty/db";
import { z } from "zod";
import { drizzleOperators } from "../products/operators";

/** SPEC §5.7 ToS window: credits older than 12 months expire. */
export const CREDIT_EXPIRY_WINDOW_MONTHS = 12;

/** UTC 'YYYY-MM' idempotency period for an expiry settlement. */
export function expiryPeriod(now: Date = new Date()): string {
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, "0");
  return `${y}-${m}`;
}

/** `now` shifted back `months` calendar months (UTC). Handles year rollover. */
export function monthsBefore(now: Date, months: number): Date {
  const d = new Date(now.getTime());
  d.setUTCMonth(d.getUTCMonth() - months);
  return d;
}

/** One ordered credit_ledger row, as the FIFO replay reads it. */
export interface FifoLedgerRow {
  /** bigint identity — the (created_at, id) tiebreak keeps replay deterministic. */
  id: number;
  /** signed integer credit delta. */
  delta: number;
  createdAt: Date;
}

export interface FifoExpiryComputation {
  /** Credits that have out-lived the window and must expire this run (>= 0). */
  expiring: number;
  /** sum(delta) over the ledger — the balance the ledger implies. */
  ledgerBalance: number;
}

/**
 * Replay the ordered ledger as dated lots consumed oldest-first, and total the
 * un-consumed credits whose lot pre-dates `cutoff`. Pure and deterministic:
 * rows are re-sorted by (createdAt, id) so callers may pass any order.
 */
export function computeFifoExpiry(rows: FifoLedgerRow[], cutoff: Date): FifoExpiryComputation {
  const sorted = [...rows].sort((a, b) => {
    const t = a.createdAt.getTime() - b.createdAt.getTime();
    return t !== 0 ? t : a.id - b.id;
  });

  // FIFO lot queue. `head` is the oldest lot with credits still remaining.
  const lots: Array<{ at: number; remaining: number }> = [];
  let head = 0;
  let ledgerBalance = 0;

  for (const row of sorted) {
    const delta = row.delta;
    ledgerBalance += delta;
    if (delta > 0) {
      lots.push({ at: row.createdAt.getTime(), remaining: delta });
    } else if (delta < 0) {
      let need = -delta;
      while (need > 0 && head < lots.length) {
        const lot = lots[head]!;
        const take = Math.min(lot.remaining, need);
        lot.remaining -= take;
        need -= take;
        if (lot.remaining === 0) head += 1;
      }
      // A ledger whose consumption exceeds its lots would be a balance bug; the
      // excess is simply dropped here (never produces negative expiry).
    }
  }

  const cutoffMs = cutoff.getTime();
  let expiring = 0;
  for (let i = head; i < lots.length; i++) {
    const lot = lots[i]!;
    if (lot.remaining > 0 && lot.at < cutoffMs) expiring += lot.remaining;
  }
  return { expiring, ledgerBalance };
}

export interface ExpireCreditsResult {
  /** true iff an expiry row was written on THIS call. */
  expired: boolean;
  /** credits expired this call (0 on a no-op). */
  credits: number;
  /** the idempotency period, 'YYYY-MM'. */
  period: string;
  /** cached balance after the call. */
  balance: number;
  /** present on a no-op: already_expired | nothing_to_expire | tenant_not_found. */
  reason?: string;
}

interface ExpireOptions {
  now?: Date;
  /** ToS window in months (default 12). */
  windowMonths?: number;
  /** Override the idempotency period (defaults to expiryPeriod(now)). */
  period?: string;
}

/**
 * Expire one tenant's over-aged credits (SPEC §5.7). Idempotent per period.
 * Writes a single reason='expiry' negative row (ref='expiry:YYYY-MM') and
 * decrements the cached balance in the SAME transaction, or no-ops when nothing
 * is old enough / this period was already settled.
 */
export async function expireCreditsForTenant(
  tenantId: string,
  options: ExpireOptions = {},
): Promise<ExpireCreditsResult> {
  const now = options.now ?? new Date();
  const windowMonths = options.windowMonths ?? CREDIT_EXPIRY_WINDOW_MONTHS;
  const period = options.period ?? expiryPeriod(now);
  const cutoff = monthsBefore(now, windowMonths);
  const cutoffIso = cutoff.toISOString();
  const ref = `expiry:${period}`;
  const { sql } = drizzleOperators();

  return withTenant(tenantId, async (tx) => {
    // DB-level idempotency (not just the queue's concurrency-1 singleton):
    // serialize concurrent settlements for THIS (tenant, period) so a manual run
    // racing the monthly cron cannot double-expire. The xact lock auto-releases
    // on commit/rollback; the loser then reads the winner's committed expiry row
    // below and no-ops. Keyed by a 64-bit hash of tenant+ref (collisions only
    // cost a little extra serialization, never correctness).
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`expiry:${tenantId}:${ref}`}, 0))`,
    );

    const balanceOf = async (): Promise<number> => {
      const cur = await tx.execute(sql`select credit_balance from tenants where id = ${tenantId}`);
      return Number(
        (cur.rows[0] as { credit_balance: number | string } | undefined)?.credit_balance ?? 0,
      );
    };

    // Idempotency: this period already settled?
    const done = await tx.execute(sql`
      select 1 from credit_ledger
       where tenant_id = ${tenantId} and reason = 'expiry' and ref = ${ref}
       limit 1`);
    if (done.rows.length > 0) {
      return { expired: false, credits: 0, period, balance: await balanceOf(), reason: "already_expired" };
    }

    // Cheap short-circuit: if the OLDEST ledger row is already inside the window,
    // no credit can be old enough to expire — skip the full replay.
    const oldest = await tx.execute(sql`
      select min(created_at) as oldest from credit_ledger where tenant_id = ${tenantId}`);
    const oldestAt = (oldest.rows[0] as { oldest: Date | string | null } | undefined)?.oldest ?? null;
    if (oldestAt === null || new Date(oldestAt).getTime() >= cutoff.getTime()) {
      return { expired: false, credits: 0, period, balance: await balanceOf(), reason: "nothing_to_expire" };
    }

    const led = await tx.execute(sql`
      select id, delta, created_at
        from credit_ledger
       where tenant_id = ${tenantId}
       order by created_at asc, id asc`);
    const rows: FifoLedgerRow[] = (led.rows as Array<{ id: number | string; delta: number | string; created_at: Date | string }>).map((r) => ({
      id: Number(r.id),
      delta: Number(r.delta),
      createdAt: r.created_at instanceof Date ? r.created_at : new Date(r.created_at),
    }));

    const { expiring } = computeFifoExpiry(rows, cutoff);
    if (expiring <= 0) {
      return { expired: false, credits: 0, period, balance: await balanceOf(), reason: "nothing_to_expire" };
    }

    // Expiry row + balance decrement, SAME transaction. Guard credit_balance > 0
    // in the predicate so the cache can never be driven negative even if the
    // ledger and cache had drifted (leg-1 reconciliation, §5.6, catches drift).
    await tx.execute(sql`
      insert into credit_ledger (tenant_id, delta, reason, ref)
      values (${tenantId}, ${-expiring}, 'expiry', ${ref})`);
    const bumped = await tx.execute(sql`
      update tenants
         set credit_balance = greatest(0, credit_balance - ${expiring})
       where id = ${tenantId}
      returning credit_balance`);
    const balance = Number(
      (bumped.rows[0] as { credit_balance: number | string } | undefined)?.credit_balance ?? 0,
    );
    return { expired: true, credits: expiring, period, balance };
  });
}

const limitSchema = z.number().int().positive().max(100_000).optional();

export interface ExpireCreditsDueResult {
  /** the settlement period, 'YYYY-MM'. */
  period: string;
  /** tenants examined this run. */
  processed: number;
  /** tenants that had credits expire this run. */
  expired: number;
  /** total credits expired across all tenants. */
  creditsExpired: number;
}

/**
 * Monthly cross-tenant sweep (SPEC §5.7): expire over-aged credits for every
 * tenant that currently holds a positive balance. Idempotent per calendar month
 * via the per-tenant ref marker, so a re-run is a clean no-op.
 *
 * DISCOVERY reads the tenants ROOT (ids only — the §3 rollup-style exception
 * @chaty/db sanctions for direct getAppDb tenant reads, same as the §11.5
 * allowance sweep); each tenant's ledger is then replayed inside its own
 * withTenant. A tenant with no over-aged credits short-circuits cheaply.
 */
export async function expireCreditsDue(
  options: { now?: Date; windowMonths?: number; limit?: number } = {},
): Promise<ExpireCreditsDueResult> {
  const now = options.now ?? new Date();
  const windowMonths = options.windowMonths ?? CREDIT_EXPIRY_WINDOW_MONTHS;
  const period = expiryPeriod(now);
  const limit = limitSchema.parse(options.limit);
  const { sql } = drizzleOperators();

  const base = sql`
    select id::text as id
      from tenants
     where credit_balance > 0
     order by created_at asc`;
  const query = limit === undefined ? base : sql`${base} limit ${limit}`;
  const res = await getAppDb().execute(query);
  const ids = (res.rows as Array<{ id: string }>).map((r) => r.id);

  let expired = 0;
  let creditsExpired = 0;
  for (const id of ids) {
    const result = await expireCreditsForTenant(id, { now, windowMonths, period });
    if (result.expired) {
      expired += 1;
      creditsExpired += result.credits;
    }
  }
  return { period, processed: ids.length, expired, creditsExpired };
}
