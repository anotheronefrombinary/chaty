/**
 * retention queue — SPEC §14.6: the nightly DATA-RETENTION sweep.
 *
 * The LIVE privacy policy (§7) and DPA (§6.2) promise Clients that End-Customer
 * conversations/messages are hard-deleted after a configurable window (default
 * 365 days) and that old orders' PII is scrubbed while non-personal totals are
 * kept. This scheduled job delivers that promise by calling @chaty/core
 * runRetentionSweep(), which:
 *   - DISCOVERS every tenant (ids + settings only — the §3 rollup-style
 *     cross-tenant read on the ops role; no tenant business data crosses a
 *     boundary);
 *   - for each, inside its own withTenant(): scrubs orders older than
 *     settings.retention_days (name/phone/email/address/comment → null, totals
 *     kept), hard-deletes conversations past the window (messages/handoffs/tags
 *     cascade; orders survive with links nulled), and sweeps end_users that have
 *     no remaining conversations.
 *
 * IDEMPOTENT: every step keys on `created_at < cutoff`, so a repeat run in the
 * same window is a clean no-op — running this NIGHTLY (or even more often) never
 * over-deletes.
 *
 * A DEDICATED queue (concurrency 1, singleton) keeps the sweep off the
 * reconciliation (rollup), allowance, sync, and ingest lanes; an ad-hoc manual
 * run queues behind the scheduled one instead of racing it. Like rollup/allowance
 * there is no fan-out enqueuer: runRetentionSweep() does its own discovery +
 * per-tenant work.
 *
 * INTEGRATOR: register the schedule in src/index.ts (this file only defines the
 * queue + cron constant — see the report). Suggested cron: 03:30 UTC, just after
 * the 03:00 reconciliation.
 */
import { runRetentionSweep } from "@chaty/core";
import type { PgBoss } from "pg-boss";
import { log } from "../log.js";
import { defineQueue } from "./define.js";
import { QUEUES, retentionPayloadSchema, type RetentionPayload } from "./types.js";

/**
 * Nightly at 03:30 UTC (SPEC §14.6; scheduled in src/index.ts by the integrator).
 * Placed after the 03:00 credit reconciliation so the two nightly jobs don't
 * contend.
 */
export const RETENTION_SWEEP_CRON = "30 3 * * *";

export const retentionQueue = defineQueue({
  name: QUEUES.retention,
  payload: retentionPayloadSchema,
  // Serial: the sweep loops tenants; one run at a time is plenty and avoids two
  // sweeps deleting the same rows concurrently.
  concurrency: 1,
  // Singleton (like rollup/allowance): at most one retention sweep active
  // cluster-wide, so an overlapping manual trigger queues behind the scheduled run.
  queueOptions: { policy: "singleton" },
  process: async (payload, job) => {
    log.info("data-retention sweep started (SPEC §14.6)", {
      queue: QUEUES.retention,
      jobId: job.id,
      trigger: payload.trigger,
    });
    const result = await runRetentionSweep();
    log.info("data-retention sweep complete", {
      queue: QUEUES.retention,
      jobId: job.id,
      trigger: payload.trigger,
      tenantsProcessed: result.tenantsProcessed,
      ordersScrubbed: result.ordersScrubbed,
      conversationsDeleted: result.conversationsDeleted,
      endUsersDeleted: result.endUsersDeleted,
      durationMs: result.durationMs,
    });
  },
});

/**
 * Manual trigger (alongside the nightly cron): run the retention sweep right now
 * — e.g. after a Client tightens their retention window and wants it applied
 * immediately. Idempotent within each tenant's window. Returns the job id, or
 * null when the singleton policy suppressed a duplicate because a run is already
 * queued or active.
 */
export async function enqueueRetentionSweep(boss: PgBoss): Promise<string | null> {
  return boss.send(QUEUES.retention, { trigger: "manual" } satisfies RetentionPayload);
}
