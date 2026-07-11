/**
 * expiry queue — SPEC §5.7: the MONTHLY 12-month FIFO credit-expiry sweep.
 *
 * Credits carry a 12-month ToS lifetime. This scheduled job reconstructs FIFO
 * consumption from each tenant's ordered credit_ledger, writes reason='expiry'
 * negative rows for credits older than the window, and decrements the cached
 * balance in the SAME transaction — all inside @chaty/core expireCreditsDue(),
 * which:
 *   - DISCOVERS tenants holding a positive balance (ids only — the §3
 *     rollup-style cross-tenant read of the tenants root, same shape as the
 *     §11.5 allowance sweep), and
 *   - EXPIRES each inside its own withTenant(): a single reason='expiry' ledger
 *     row (ref='expiry:YYYY-MM') + a matching balance decrement, one transaction.
 *
 * That ref is the idempotency key: a tenant is settled AT MOST ONCE per calendar
 * month, so running this daily (or retrying) is safe — a UTC month rollover is
 * picked up within a day and never double-expired.
 *
 * A DEDICATED queue (concurrency 1, singleton) keeps expiry off the
 * reconciliation / allowance / sync / ingest lanes and guarantees at most one
 * sweep is ever active cluster-wide.
 */
import { expireCreditsDue } from "@chaty/core";
import type { PgBoss } from "pg-boss";
import { log } from "../log.js";
import { defineQueue } from "./define.js";
import { QUEUES, expiryPayloadSchema, type ExpiryPayload } from "./types.js";

/**
 * Monthly on the 1st at 01:30 UTC (SPEC §5.7). expiryPeriod() is UTC 'YYYY-MM',
 * so the run settles the month it fires in; the per-tenant ref marker keeps any
 * extra run within the month a clean no-op. (REGISTER in src/index.ts —
 * integrator-owned; reported by this agent.)
 */
export const EXPIRY_SWEEP_CRON = "30 1 1 * *";

export const expiryQueue = defineQueue({
  name: QUEUES.expiry,
  payload: expiryPayloadSchema,
  // Serial: the sweep loops tenants; one run at a time avoids two sweeps
  // contending on the same period marker.
  concurrency: 1,
  queueOptions: { policy: "singleton" },
  process: async (payload, job) => {
    log.info("monthly credit-expiry sweep started (SPEC §5.7)", {
      queue: QUEUES.expiry,
      jobId: job.id,
      trigger: payload.trigger,
    });
    const result = await expireCreditsDue();
    log.info("monthly credit-expiry sweep complete", {
      queue: QUEUES.expiry,
      jobId: job.id,
      trigger: payload.trigger,
      period: result.period,
      processed: result.processed,
      expired: result.expired,
      creditsExpired: result.creditsExpired,
    });
  },
});

/**
 * Manual trigger (alongside the monthly cron): run the expiry sweep now — e.g.
 * to settle a missed month. Idempotent via the per-tenant ref marker. Returns
 * the job id, or null when the singleton policy suppressed a duplicate.
 */
export async function enqueueExpirySweep(boss: PgBoss): Promise<string | null> {
  return boss.send(QUEUES.expiry, { trigger: "manual" } satisfies ExpiryPayload);
}
