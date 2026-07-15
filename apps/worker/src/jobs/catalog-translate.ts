/**
 * catalog_translate queue — SPEC §5: catalog machine-translation.
 *
 * Two shapes on one queue:
 *  - { tenantId, entityType, entityId } — refresh translations for ONE entity.
 *    Enqueued best-effort post-commit by the catalog write paths (@chaty/core
 *    enqueueTranslateBestEffort). Calls @chaty/core translateEntityDue, which
 *    runs inside withTenant(tenantId): re-translates the fields whose SOURCE
 *    drifted (manual overrides never clobbered), honoring the per-tenant daily
 *    character cap.
 *  - { trigger: "nightly-sweep" } — the 04:15 UTC scheduled marker (src/index.ts
 *    schedules it via CATALOG_TRANSLATE_CRON). Its handler discovers every
 *    tenant with configured locales (cross-tenant, ids only — the §3 rollup-style
 *    exception: no credentials, just which tenants to reconcile) and, per tenant
 *    inside its own withTenant, re-translates drifted entities and prunes orphans.
 *
 * Feature is invisible when GOOGLE_TRANSLATE_API_KEY is unset: translateEntityDue
 * and sweepTenantTranslations both no-op, so this queue quietly does nothing.
 */
import { sweepTenantTranslations, translateEntityDue } from "@chaty/core";
import { dangerouslyCrossTenantDb } from "@chaty/db";
import { z } from "zod";
import { log } from "../log.js";
import { defineQueue } from "./define.js";
import { QUEUES, catalogTranslatePayloadSchema } from "./types.js";

/** Nightly catalog translation reconcile (SPEC §5) — 04:15 UTC. */
export const CATALOG_TRANSLATE_CRON = "15 4 * * *";

const sweepRowSchema = z.strictObject({ tenant_id: z.uuid() });

/** Minimal cross-tenant read surface — injectable so tests need no ops role. */
export interface SweepDb {
  execute(query: string): Promise<{ rows: unknown[] }>;
}

export interface TranslateSweepResult {
  tenants: number;
  translated: number;
  capped: number;
}

/** Per-tenant reconcile seam — the live @chaty/core call by default, a spy in tests. */
export type TenantSweep = (tenantId: string) => Promise<{ translated: number; capped: boolean }>;

/**
 * Fan out the nightly translation reconcile: every tenant with a non-empty
 * settings.locales array gets re-translated (drifted sources only) and pruned,
 * inside its own withTenant (app role) via @chaty/core.
 */
export async function runNightlyTranslateSweep(
  db: SweepDb = dangerouslyCrossTenantDb(),
  sweepTenant: TenantSweep = (id) => sweepTenantTranslations(id),
): Promise<TranslateSweepResult> {
  // ROLE NOTE (SPEC §3 item 3): genuinely cross-tenant discovery — tenant ids
  // only, NO credentials. Every per-tenant reconcile downstream runs withTenant.
  const result = await db.execute(`
    select id::text as tenant_id
      from tenants
     where settings ? 'locales'
       and jsonb_array_length(settings->'locales') > 0
     order by id
  `);

  let translated = 0;
  let capped = 0;
  for (const raw of result.rows) {
    const row = sweepRowSchema.parse(raw);
    const r = await sweepTenant(row.tenant_id);
    translated += r.translated;
    if (r.capped) capped++;
  }
  return { tenants: result.rows.length, translated, capped };
}

export const catalogTranslateQueue = defineQueue({
  name: QUEUES.catalogTranslate,
  payload: catalogTranslatePayloadSchema,
  // SPEC §5 batch/cost control: modest parallelism, like sync/ingest.
  concurrency: 2,
  process: async (payload, job) => {
    if ("trigger" in payload) {
      const result = await runNightlyTranslateSweep();
      log.info("nightly catalog translate sweep complete (SPEC §5)", {
        queue: QUEUES.catalogTranslate,
        jobId: job.id,
        ...result,
      });
      return;
    }

    const result = await translateEntityDue(payload.tenantId, payload.entityType, payload.entityId);
    log.info("catalog entity translated", {
      queue: QUEUES.catalogTranslate,
      jobId: job.id,
      tenantId: payload.tenantId,
      entityType: payload.entityType,
      entityId: payload.entityId,
      ...result,
    });
  },
});
