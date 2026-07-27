/**
 * Queue registry — the single list src/index.ts consumes to create queues
 * and register workers. Five job classes per SPEC §14.5 with their
 * per-queue concurrency, plus the shared dead-letter queue.
 */
import type { Job } from "pg-boss";
import { log } from "../log.js";
import { captureWorkerException } from "../sentry.js";
import { allowanceQueue } from "./allowance.js";
import { analysisQueue } from "./analysis.js";
import { catalogTranslateQueue } from "./catalog-translate.js";
import { channelTokenRefreshQueue } from "./channel-token-refresh.js";
import type { QueueDefinition } from "./define.js";
import { expiryQueue } from "./expiry.js";
import { faqSuggestionQueue } from "./faq-suggestion.js";
import { helpcenterHoldingQueue } from "./helpcenter-holding.js";
import { ingestQueue } from "./ingest.js";
import { tenantDailyQueue } from "./reconciliation.js";
import { retentionQueue } from "./retention.js";
import { rollupQueue } from "./rollup.js";
import { syncQueue } from "./sync.js";
import { DEAD_LETTER_QUEUE } from "./types.js";
import { webhookQueue } from "./webhook.js";

/**
 * Terminal alert queue (SPEC §14.5): exhausted jobs arrive here carrying
 * their original payload. The worker's only duty is to surface them as
 * error-level structured logs — the week-1 alert channel; richer routing
 * (email/Telegram, §14.4) plugs in here later. Defined by hand rather than
 * via defineQueue: it accepts any payload and must never retry or
 * dead-letter onward (that would cycle).
 */
/** Pull tenant/conversation ids out of an exhausted job's payload, if present. */
function payloadIds(data: unknown): { tenantId?: string; conversationId?: string } {
  if (typeof data !== "object" || data === null) return {};
  const record = data as Record<string, unknown>;
  const ids: { tenantId?: string; conversationId?: string } = {};
  if (typeof record["tenantId"] === "string") ids.tenantId = record["tenantId"];
  if (typeof record["conversationId"] === "string") {
    ids.conversationId = record["conversationId"];
  }
  return ids;
}

const deadLetterQueue: QueueDefinition = {
  name: DEAD_LETTER_QUEUE,
  queueOptions: { retryLimit: 0, retryBackoff: false, retryDelay: 0 },
  workOptions: { localConcurrency: 1 },
  handler: async (jobs: Job<unknown>[]): Promise<void> => {
    for (const job of jobs) {
      log.error("job exhausted all retries and was dead-lettered — investigate (SPEC §14.5)", {
        queue: DEAD_LETTER_QUEUE,
        jobId: job.id,
        // Original payloads are ids by design (jobs/types.ts) — safe to log.
        payload: job.data,
      });
      // Terminal alert to Sentry (§14.5) — one event per exhausted job, tagged
      // with the payload's tenant/conversation ids where present (ids only, no
      // bodies). No-op when Sentry is off.
      const ids = payloadIds(job.data);
      captureWorkerException(
        new Error(`job dead-lettered after exhausting all retries (job ${job.id})`),
        { queue: DEAD_LETTER_QUEUE, jobId: String(job.id), ...ids },
      );
    }
  },
};

/**
 * Order matters on boot: the dead-letter queue must be created before the
 * job queues, because pg-boss validates each queue's `deadLetter` target at
 * creation time.
 */
export const queueRegistry: readonly QueueDefinition[] = [
  deadLetterQueue, // concurrency 1 — alert surface, not a job class
  ingestQueue, // concurrency 2 (SPEC §14.5)
  syncQueue, // concurrency 2
  webhookQueue, // concurrency 8
  analysisQueue, // concurrency 4
  rollupQueue, // concurrency 1
  allowanceQueue, // concurrency 1 — SPEC §11.5 monthly allowance sweep
  retentionQueue, // concurrency 1 — SPEC §14.6 nightly data-retention sweep
  faqSuggestionQueue, // concurrency 1 — SPEC §16.6 nightly FAQ-flywheel sweep
  expiryQueue, // concurrency 1 — SPEC §5.7 monthly FIFO credit-expiry sweep
  tenantDailyQueue, // concurrency 1 — SPEC §5.6/§14.7 nightly reconciliation + rollup
  helpcenterHoldingQueue, // concurrency 1 — SPEC §11.1/§11.4 ~60s ask-a-human holding nudge
  catalogTranslateQueue, // concurrency 2 — SPEC §5 catalog machine-translation
  channelTokenRefreshQueue, // concurrency 1 — SP1 Connect design §10 daily token-refresh sweep
];
