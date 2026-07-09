/**
 * ingest queue — SPEC §7.1: one job per document, doing fetch/crawl →
 * chunk → embed → store as a single unit (§14.5).
 *
 * The pipeline implementation lands in week 2 (build-order phase 3, §10);
 * this stub locks in the queue topology, retry policy, and payload contract
 * now so producers can be written against it. When implemented, every DB
 * step runs inside withTenant(payload.tenantId) on the RLS-bound app role.
 */
import { log } from "../log.js";
import { defineQueue } from "./define.js";
import { QUEUES, ingestPayloadSchema } from "./types.js";

export const ingestQueue = defineQueue({
  name: QUEUES.ingest,
  payload: ingestPayloadSchema,
  // SPEC §14.5 — a 50-page crawl must never head-of-line-block webhooks.
  concurrency: 2,
  process: async (payload, job) => {
    log.info("ingest job received — pipeline not implemented yet (lands week 2)", {
      queue: QUEUES.ingest,
      jobId: job.id,
      tenantId: payload.tenantId,
      documentId: payload.documentId,
    });
  },
});
