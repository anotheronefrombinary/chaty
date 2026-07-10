/**
 * webhook queue — SPEC §14.5: processing of provider events (Stripe now;
 * Telegram/Meta/WooCommerce/Shopify in phase 2) that the web app has already
 * VERIFIED and persisted to `webhook_events` (row + payload) — the payload
 * carries only { provider, eventId }, and the handler loads the body from
 * `webhook_events` by id (§14.5 transactional rule: nothing sensitive lives in
 * pg-boss rows).
 *
 * Stripe: the web route grants credits synchronously and commits before its 200
 * (§5.2), so this queue path is the RETRY / dead-letter / manual re-drive for a
 * stored Stripe event. processStripeWebhookJob re-runs the SAME idempotent
 * settlement (grant is deduped by the ledger purchase-ref; the §5.4 budget
 * recompute is naturally idempotent), so double-processing is harmless.
 */
import { processStripeWebhookJob } from "@chaty/core";
import { log } from "../log.js";
import { defineQueue } from "./define.js";
import { QUEUES, webhookPayloadSchema } from "./types.js";

export const webhookQueue = defineQueue({
  name: QUEUES.webhook,
  payload: webhookPayloadSchema,
  // SPEC §14.5 — highest concurrency: webhooks are latency-sensitive and
  // must never queue behind crawls or syncs.
  concurrency: 8,
  process: async (payload, job) => {
    if (payload.provider === "stripe") {
      const result = await processStripeWebhookJob(payload.eventId);
      log.info("stripe webhook job processed", {
        queue: QUEUES.webhook,
        jobId: job.id,
        eventId: payload.eventId,
        found: result.found,
        alreadyProcessed: result.alreadyProcessed,
        handled: result.handled,
        ...(result.tenantId ? { tenantId: result.tenantId } : {}),
      });
      return;
    }

    // Other providers land with their producers in phase 2 (§11.1).
    log.info("webhook job received — provider dispatch not implemented yet", {
      queue: QUEUES.webhook,
      jobId: job.id,
      provider: payload.provider,
      eventId: payload.eventId,
    });
  },
});
