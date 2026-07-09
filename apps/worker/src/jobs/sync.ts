/**
 * sync queue — SPEC §11.2: one full mark-and-sweep catalog sync per
 * connection (WooCommerce first, then Shopify, then CS-Cart).
 *
 * The sync implementation lands in phase 3 (§11.6 roadmap); this stub locks
 * in the queue topology, retry policy, and payload contract now. When
 * implemented, upserts go through the same product services as every other
 * write path, inside withTenant(payload.tenantId) — sweep included, with the
 * §11.2 wipeout guard.
 */
import { log } from "../log.js";
import { defineQueue } from "./define.js";
import { QUEUES, syncPayloadSchema } from "./types.js";

export const syncQueue = defineQueue({
  name: QUEUES.sync,
  payload: syncPayloadSchema,
  // SPEC §14.5 per-queue concurrency: full-catalog syncs are heavy.
  concurrency: 2,
  process: async (payload, job) => {
    log.info("sync job received — catalog sync not implemented yet (lands phase 3)", {
      queue: QUEUES.sync,
      jobId: job.id,
      tenantId: payload.tenantId,
      connectionId: payload.connectionId,
      platform: payload.platform,
      trigger: payload.trigger,
    });
  },
});
