/**
 * sync queue — SPEC §11.2: mark-and-sweep catalog sync (WooCommerce first, then
 * Shopify, then CS-Cart).
 *
 * Two shapes on one queue:
 *  - { trigger: "nightly-sweep" } — the scheduled marker (src/index.ts schedules
 *    it via SYNC_NIGHTLY_CRON). Its handler discovers every ACTIVE
 *    catalog_connection (cross-tenant, ids only — the §3 rollup-style exception:
 *    it reads no credentials, just which connections to refresh) and fans out
 *    one per-connection { tenantId, connectionId, platform, trigger:'nightly' }
 *    job each.
 *  - { tenantId, connectionId, platform, trigger } — one connection's full sync.
 *    It calls @chaty/core syncCatalog, which resolves + decrypts the connection,
 *    upserts every product through the SAME createProduct/updateProduct service,
 *    and runs the mark-and-sweep with the §11.2 wipeout guard — all inside
 *    withTenant(tenantId).
 *
 * NOTE (phase-3 skeleton): concrete platform adapters (Woo/Shopify/CS-Cart)
 * register on @chaty/core's catalogAdapterRegistry. Until an adapter for a
 * platform is registered (and imported on worker boot so it self-registers),
 * syncCatalog returns { status:'skipped', reason:'no_adapter' } — a clean no-op,
 * never a crash.
 */
import { syncCatalog } from "@chaty/core";
import { dangerouslyCrossTenantDb } from "@chaty/db";
import { z } from "zod";
import { log } from "../log.js";
import { defineQueue } from "./define.js";
import { QUEUES, syncPayloadSchema, type SyncConnectionPayload } from "./types.js";

/** Nightly full catalog sync (SPEC §11.2 "a nightly full sync catches drift") — 02:30 UTC. */
export const SYNC_NIGHTLY_CRON = "30 2 * * *";

/**
 * How the nightly sweep enqueues per-connection jobs. src/index.ts injects the
 * live boss instance's send() on boot (the handler cannot import it — the
 * instance is created there); tests inject a spy. Mirrors the ingest recrawl.
 */
export type EnqueueSyncJob = (payload: SyncConnectionPayload) => Promise<string | null>;

let enqueueSyncJob: EnqueueSyncJob | null = null;

export function setSyncEnqueuer(enqueue: EnqueueSyncJob): void {
  enqueueSyncJob = enqueue;
}

const sweepRowSchema = z.strictObject({
  tenant_id: z.uuid(),
  connection_id: z.uuid(),
  platform: z.enum(["woocommerce", "shopify", "cscart"]),
});

/** Minimal cross-tenant read surface — injectable so tests need no ops role. */
export interface SweepDb {
  execute(query: string): Promise<{ rows: unknown[] }>;
}

export interface SweepResult {
  connectionsFound: number;
  enqueued: number;
}

/**
 * Fan out the nightly full sync: every ACTIVE catalog_connection, across all
 * tenants, gets one ordinary per-connection sync job. `disabled`/`failed`
 * connections are skipped — a failed connection stays failed until the owner
 * fixes credentials and hits "Sync now" (re-pulling a known-broken store nightly
 * just burns API calls; the failed banner is already up).
 */
export async function runNightlyCatalogSweep(
  enqueue: EnqueueSyncJob,
  db: SweepDb = dangerouslyCrossTenantDb(),
): Promise<SweepResult> {
  // ROLE NOTE (SPEC §3 item 3): genuinely cross-tenant discovery — ids +
  // platform only, NO credentials. Every per-connection sync downstream runs
  // withTenant on the app role and decrypts its own creds.
  const result = await db.execute(`
    select tenant_id::text as tenant_id,
           id::text        as connection_id,
           platform        as platform
      from catalog_connections
     where status = 'active'
     order by tenant_id, id
  `);

  let enqueued = 0;
  for (const raw of result.rows) {
    const row = sweepRowSchema.parse(raw);
    await enqueue({
      tenantId: row.tenant_id,
      connectionId: row.connection_id,
      platform: row.platform,
      trigger: "nightly",
    });
    enqueued++;
  }
  return { connectionsFound: result.rows.length, enqueued };
}

export const syncQueue = defineQueue({
  name: QUEUES.sync,
  payload: syncPayloadSchema,
  // SPEC §14.5 per-queue concurrency: full-catalog syncs are heavy.
  concurrency: 2,
  process: async (payload, job) => {
    if (payload.trigger === "nightly-sweep") {
      const enqueue = enqueueSyncJob;
      if (enqueue === null) {
        // Boot wiring bug — retry/dead-letter keeps it loudly visible.
        throw new Error(
          "sync nightly-sweep job ran before setSyncEnqueuer() — src/index.ts must wire the boss instance on boot",
        );
      }
      const result = await runNightlyCatalogSweep(enqueue);
      log.info("nightly catalog sync fan-out complete (SPEC §11.2)", {
        queue: QUEUES.sync,
        jobId: job.id,
        ...result,
      });
      return;
    }

    // One connection's full mark-and-sweep sync (through @chaty/core).
    const result = await syncCatalog(payload.tenantId, payload.connectionId);
    const fields = {
      queue: QUEUES.sync,
      jobId: job.id,
      tenantId: payload.tenantId,
      connectionId: payload.connectionId,
      platform: payload.platform,
      trigger: payload.trigger,
      status: result.status,
      created: result.created,
      updated: result.updated,
      deactivated: result.deactivated,
      ...(result.reason ? { reason: result.reason } : {}),
      ...(result.warnings.length > 0 ? { warnings: result.warnings.length } : {}),
    };
    if (result.status === "synced") {
      log.info("catalog sync complete", fields);
    } else {
      // failed (banner surfaces) / skipped (no adapter yet) / not_found.
      log.warn(`catalog sync ${result.status}`, fields);
    }
  },
});
