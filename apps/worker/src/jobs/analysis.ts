/**
 * analysis queue — SPEC §11.4: idle-conversation analysis (summary,
 * resolution marking, durable memory extraction).
 *
 * The analysis implementation lands in phase 2 (§11.6 roadmap); this stub
 * locks in the queue topology, retry policy, and payload contract. When
 * implemented, it runs inside withTenant(payload.tenantId) on the RLS-bound
 * app role, with inference on the internal platform key (§5.4 — idle
 * analysis is platform-side work, never the tenant's budget).
 */
import { log } from "../log.js";
import { defineQueue } from "./define.js";
import { QUEUES, analysisPayloadSchema } from "./types.js";

export const analysisQueue = defineQueue({
  name: QUEUES.analysis,
  payload: analysisPayloadSchema,
  // SPEC §14.5 per-queue concurrency.
  concurrency: 4,
  process: async (payload, job) => {
    log.info("analysis job received — analysis not implemented yet (lands phase 2)", {
      queue: QUEUES.analysis,
      jobId: job.id,
      tenantId: payload.tenantId,
      conversationId: payload.conversationId,
    });
  },
});
