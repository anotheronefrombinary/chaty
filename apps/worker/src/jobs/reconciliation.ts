/**
 * tenant_daily queue — SPEC §5.6/§14.7: the NIGHTLY reconciliation leg-2 +
 * tenant_daily rollup writer + spend-anomaly push.
 *
 * Leg-1 (rollup.ts) reconciles cached credit_balance against the ledger. This
 * job is leg-2 and the analytics materializer, all inside @chaty/core:
 *   - reconcileTenantDaily() — per tenant, reconcile summed messages.cost_usd
 *     against the tenant's true LiteLLM /spend/logs spend (gated on proxy
 *     reachability; falls back to the messages sum when unreachable), record the
 *     ancillary-cost ratio, and upsert the §14.7 tenant_daily rollup with
 *     cost_usd sourced from the reconciled spend. Cross-tenant BYPASSRLS write —
 *     a sanctioned §3 ops-role job, never a request handler.
 *   - detectSpendAnomalies() + pushSpendAnomalies() — flag tenants whose
 *     most-recent-day cost exceeds 5× their trailing-30-day mean and push each to
 *     the owner's Telegram via notification_routes + the platform bot. No-ops
 *     cleanly when TELEGRAM_BOT_TOKEN is unset.
 *
 * A DEDICATED queue (concurrency 1, singleton) keeps this off the leg-1 rollup,
 * allowance, sync, and ingest lanes.
 */
import {
  detectSpendAnomalies,
  pushSpendAnomalies,
  reconcileCatalogDenorms,
  reconcileTenantDaily,
} from "@chaty/core";
import type { PgBoss } from "pg-boss";
import { errorFields, log } from "../log.js";
import { defineQueue } from "./define.js";
import { QUEUES, tenantDailyPayloadSchema, type TenantDailyPayload } from "./types.js";

/**
 * Nightly at 03:30 UTC (SPEC §5.6/§14.7) — after leg-1's 03:00 run and once the
 * prior UTC day is fully settled (reconcileTenantDaily rolls up the previous
 * day). REGISTER in src/index.ts — integrator-owned; reported by this agent.
 */
export const TENANT_DAILY_CRON = "30 3 * * *";

/**
 * Reconcile + write the rollup, then detect and push spend anomalies. Exported
 * so an operator can run it from a REPL/script without the queue.
 */
export async function runTenantDailyReconciliation(): Promise<void> {
  const recon = await reconcileTenantDaily();
  const withRatio = recon.rows.filter((r) => r.ancillaryRatio !== null).length;
  log.info("tenant_daily reconciliation complete (SPEC §5.6/§14.7)", {
    queue: QUEUES.tenantDaily,
    day: recon.day,
    tenantsWritten: recon.tenantsWritten,
    litellmAvailable: recon.litellmAvailable,
    tenantsWithLiveSpend: withRatio,
  });

  // Evaluate anomalies on the COMPLETE day we just reconciled (not the few
  // hours since 00:00 UTC), then push each to the owner's Telegram.
  const anomalies = await detectSpendAnomalies({ day: recon.day });
  if (anomalies.length > 0) {
    const push = await pushSpendAnomalies(anomalies);
    log.warn("spend anomalies detected — pushed to owner Telegram (SPEC §14.7)", {
      queue: QUEUES.tenantDaily,
      anomalies: anomalies.length,
      configured: push.configured,
      delivered: push.delivered,
    });
  }

  // §1/§2 catalog denorm re-verify belt — best-effort trailing step. A catalog
  // hiccup must NEVER fail the billing reconciliation, so it is fully isolated.
  try {
    const denorm = await reconcileCatalogDenorms();
    log.info("catalog denorm re-verify complete (SPEC §1/§2)", {
      queue: QUEUES.tenantDaily,
      tenants: denorm.tenants,
    });
  } catch (err) {
    log.warn("catalog denorm re-verify failed (non-fatal)", {
      queue: QUEUES.tenantDaily,
      ...errorFields(err),
    });
  }
}

export const tenantDailyQueue = defineQueue({
  name: QUEUES.tenantDaily,
  payload: tenantDailyPayloadSchema,
  // Serial + singleton: a full cross-tenant reconciliation must never race itself.
  concurrency: 1,
  queueOptions: { policy: "singleton" },
  process: async (payload, job) => {
    log.info("tenant_daily reconciliation started", {
      queue: QUEUES.tenantDaily,
      jobId: job.id,
      trigger: payload.trigger,
    });
    await runTenantDailyReconciliation();
  },
});

/**
 * Manual trigger (alongside the nightly cron): reconcile + write the rollup now.
 * Idempotent (the upsert is keyed on (tenant_id, day)). Returns the job id, or
 * null when the singleton policy suppressed a duplicate.
 */
export async function enqueueTenantDaily(boss: PgBoss): Promise<string | null> {
  return boss.send(QUEUES.tenantDaily, { trigger: "manual" } satisfies TenantDailyPayload);
}
