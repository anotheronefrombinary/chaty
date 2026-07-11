/**
 * allowance queue — SPEC §11.5: the monthly plan-credit ALLOWANCE sweep.
 *
 * Every plan includes a monthly credit allowance (PLANS[id].monthlyCreditAllowance)
 * layered ON TOP of prepaid top-ups. This scheduled job grants each eligible
 * tenant its allowance for the current calendar month by calling @chaty/core
 * grantAllowancesDue(), which:
 *   - DISCOVERS tenants whose allowance_granted_period != this period AND whose
 *     subscription is active/trialing AND that are not an expired trial — ids +
 *     plan only, the §3 rollup-style cross-tenant read (no tenant business data,
 *     no credentials);
 *   - GRANTS each inside its own withTenant() via the credit ledger (a positive
 *     reason='adjustment' row + a matching cached-balance bump, one transaction),
 *     atomically CLAIMING the tenants.allowance_granted_period marker.
 *
 * That marker is the idempotency key: a tenant is credited AT MOST ONCE per
 * calendar month, so running this DAILY is safe — a UTC month rollover is picked
 * up within a day and never double-granted, even if two runs overlap (they
 * serialize on the row and exactly one wins).
 *
 * A DEDICATED queue (concurrency 1) keeps allowance grants off the reconciliation
 * (rollup), sync, and ingest lanes; the singleton policy means an ad-hoc manual
 * run queues behind the scheduled one instead of racing it. Unlike sync/ingest,
 * there is no fan-out enqueuer to wire: grantAllowancesDue() does its own
 * discovery + per-tenant grants directly (same self-contained shape as rollup).
 */
import { grantAllowancesDue } from "@chaty/core";
import type { PgBoss } from "pg-boss";
import { log } from "../log.js";
import { defineQueue } from "./define.js";
import { QUEUES, allowancePayloadSchema, type AllowancePayload } from "./types.js";

/**
 * Daily at 00:15 UTC (SPEC §11.5). currentPeriod() is UTC 'YYYY-MM', so a run
 * shortly after the UTC month boundary grants the new period's allowance; the
 * idempotency marker keeps every other daily run for the month a clean no-op.
 */
export const ALLOWANCE_SWEEP_CRON = "15 0 * * *";

export const allowanceQueue = defineQueue({
  name: QUEUES.allowance,
  payload: allowancePayloadSchema,
  // Serial: the sweep loops tenants; one run at a time is plenty and avoids two
  // sweeps contending on the same period marker.
  concurrency: 1,
  // Singleton (like rollup): at most one allowance sweep active cluster-wide, so
  // an overlapping manual trigger queues behind the scheduled run.
  queueOptions: { policy: "singleton" },
  process: async (payload, job) => {
    log.info("monthly allowance sweep started (SPEC §11.5)", {
      queue: QUEUES.allowance,
      jobId: job.id,
      trigger: payload.trigger,
    });
    const result = await grantAllowancesDue();
    log.info("monthly allowance sweep complete", {
      queue: QUEUES.allowance,
      jobId: job.id,
      trigger: payload.trigger,
      period: result.period,
      processed: result.processed,
      granted: result.granted,
    });
  },
});

/**
 * Manual trigger (alongside the daily cron): grant any due allowances right now
 * — e.g. after a manual pilot plan change or to backfill a missed run. Idempotent
 * via the same marker. Returns the job id, or null when the singleton policy
 * suppressed a duplicate because a run is already queued or active.
 */
export async function enqueueAllowanceSweep(boss: PgBoss): Promise<string | null> {
  return boss.send(QUEUES.allowance, { trigger: "manual" } satisfies AllowancePayload);
}
