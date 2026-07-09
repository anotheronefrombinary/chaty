/**
 * webhook queue — SPEC §14.5: processing of provider events (Stripe,
 * Telegram, Meta, WooCommerce, Shopify) that the web app has already
 * verified, persisted to `webhook_events`, and enqueued — row and job in
 * the SAME transaction, 200 only after commit, so a crash can never record
 * an event as seen while losing its job.
 *
 * Dispatch lands with its producers (Stripe in week 5, channels in phase 2);
 * this stub locks in the queue topology, retry policy, and payload contract.
 * When implemented, the handler loads the event body from `webhook_events`
 * by (provider, eventId), resolves the tenant from the payload via the
 * narrowly-scoped dispatcher path (§3 item 3), then enters
 * withTenant(tenantId) for everything that follows.
 */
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
    log.info("webhook job received — dispatch not implemented yet (lands with its producers)", {
      queue: QUEUES.webhook,
      jobId: job.id,
      provider: payload.provider,
      eventId: payload.eventId,
    });
  },
});
