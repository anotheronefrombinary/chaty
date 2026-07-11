/**
 * Queue registry — the single list src/index.ts consumes to create queues
 * and register workers. Five job classes per SPEC §14.5 with their
 * per-queue concurrency, plus the shared dead-letter queue.
 */
import type { Job } from "pg-boss";
import { log } from "../log.js";
import { allowanceQueue } from "./allowance.js";
import { analysisQueue } from "./analysis.js";
import type { QueueDefinition } from "./define.js";
import { ingestQueue } from "./ingest.js";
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
];
