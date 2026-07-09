/**
 * rollup queue — the REAL nightly credit reconciliation of SPEC §5.6:
 * per tenant, sum(credit_ledger.delta) must equal tenants.credit_balance
 * (the ledger is the source of truth; the balance is a cache maintained by
 * the purchase/reservation/refund/expiry write paths). Any drift means a
 * write-path bug or operator mistake — logged as a structured warning, the
 * §5.6 "alert on mismatch". Read-only by design: it never repairs balances
 * automatically; a human decides on an `adjustment` ledger row.
 *
 * ROLE NOTE (SPEC §3 item 3): this job is one of the few sanctioned users of
 * the BYPASSRLS ops role — its entire purpose is to read every tenant's
 * ledger in one pass, so it is genuinely cross-tenant. Everything else in
 * this worker stays on withTenant()/the app role.
 *
 * §5.6 SECOND LEG — NOT implemented yet (lands week 5 with LiteLLM): summed
 * `messages.cost_usd` per tenant reconciled against LiteLLM's per-tenant
 * spend logs, because per-reply ancillary calls (rewrite, classifier,
 * guards, embeddings) never appear in the main call's totalUsage and margin
 * math must use true spend (§14.7). When that leg lands, rows with
 * `messages.is_playground = true` MUST be excluded from the per-tenant sum:
 * playground inference rides the internal platform key (§14.2), not the
 * tenant's virtual key, so counting those rows would trip the mismatch
 * alert on every playground-active tenant (§5.6).
 */
import { dangerouslyCrossTenantDb } from "@chaty/db";
import type { PgBoss } from "pg-boss";
import { z } from "zod";
import { log } from "../log.js";
import { defineQueue } from "./define.js";
import { QUEUES, rollupPayloadSchema, type RollupPayload } from "./types.js";

/** Nightly at 03:00 UTC (SPEC §5.6; scheduled in src/index.ts). */
export const ROLLUP_CRON = "0 3 * * *";

const reconciliationRowSchema = z.strictObject({
  tenant_id: z.uuid(),
  slug: z.string(),
  credit_balance: z.number().int(),
  ledger_sum: z.number().int(),
});

export interface CreditMismatch {
  tenantId: string;
  slug: string;
  /** tenants.credit_balance — the cache the app serves and gates on. */
  cachedBalance: number;
  /** sum(credit_ledger.delta) — the source of truth. */
  ledgerSum: number;
  /** cachedBalance − ledgerSum: positive means the cache over-credits. */
  drift: number;
}

export interface CreditReconciliationResult {
  tenantsChecked: number;
  mismatches: CreditMismatch[];
  durationMs: number;
}

/**
 * Compare every tenant's cached credit_balance against its ledger sum and
 * log each mismatch as a structured warning. Exported directly so an
 * operator can run it from a REPL/script without going through the queue.
 */
export async function reconcileCreditBalances(): Promise<CreditReconciliationResult> {
  const startedAt = performance.now();
  const db = dangerouslyCrossTenantDb();

  // Single aggregate pass on the ops role. LEFT JOIN so a tenant with zero
  // ledger rows is still checked — its cached balance must then be 0.
  // sum() over integers returns bigint; the ::int cast keeps it a JS number
  // (safe: balances are credits, integer-bounded by §5's packs).
  const result = await db.execute(`
    select t.id::text                     as tenant_id,
           t.slug                         as slug,
           t.credit_balance               as credit_balance,
           coalesce(sum(l.delta), 0)::int as ledger_sum
      from tenants t
      left join credit_ledger l on l.tenant_id = t.id
     group by t.id, t.slug, t.credit_balance
     order by t.slug
  `);

  const mismatches: CreditMismatch[] = [];
  for (const raw of result.rows) {
    const row = reconciliationRowSchema.parse(raw);
    if (row.credit_balance !== row.ledger_sum) {
      const mismatch: CreditMismatch = {
        tenantId: row.tenant_id,
        slug: row.slug,
        cachedBalance: row.credit_balance,
        ledgerSum: row.ledger_sum,
        drift: row.credit_balance - row.ledger_sum,
      };
      mismatches.push(mismatch);
      log.warn("credit reconciliation mismatch — cached balance drifted from ledger (SPEC §5.6)", {
        queue: QUEUES.rollup,
        ...mismatch,
      });
    }
  }

  return {
    tenantsChecked: result.rows.length,
    mismatches,
    durationMs: Math.round(performance.now() - startedAt),
  };
}

export const rollupQueue = defineQueue({
  name: QUEUES.rollup,
  payload: rollupPayloadSchema,
  // SPEC §14.5 per-queue concurrency: 1 — reconciliation must never race itself.
  concurrency: 1,
  // Belt-and-suspenders on top of concurrency 1: singleton policy means at
  // most one rollup job is ever *active* cluster-wide, so an overlapping
  // manual trigger queues behind the cron run instead of running beside it.
  queueOptions: { policy: "singleton" },
  process: async (payload, job) => {
    log.info("credit reconciliation started", {
      queue: QUEUES.rollup,
      jobId: job.id,
      trigger: payload.trigger,
    });
    const result = await reconcileCreditBalances();
    const summary = {
      queue: QUEUES.rollup,
      jobId: job.id,
      trigger: payload.trigger,
      tenantsChecked: result.tenantsChecked,
      mismatchCount: result.mismatches.length,
      durationMs: result.durationMs,
    };
    if (result.mismatches.length > 0) {
      log.warn("credit reconciliation finished WITH MISMATCHES — investigate before touching balances", summary);
    } else {
      log.info("credit reconciliation finished clean", summary);
    }
  },
});

/**
 * Manual trigger (SPEC §5.6 alongside the nightly cron): enqueue a
 * reconciliation run right now — e.g. after a support incident or a manual
 * ledger adjustment. Returns the job id, or null when the singleton policy
 * suppressed a duplicate because a run is already queued or active.
 */
export async function enqueueRollup(boss: PgBoss): Promise<string | null> {
  return boss.send(QUEUES.rollup, { trigger: "manual" } satisfies RollupPayload);
}
