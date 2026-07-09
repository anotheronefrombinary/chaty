/**
 * defineQueue() — the handler-registry building block.
 *
 * Every src/jobs/<queue>.ts module builds its QueueDefinition with this
 * helper, which pins the SPEC §14.5 retry policy (×5 exponential →
 * dead-letter), the per-queue concurrency, and boundary validation: the
 * payload is zod-parsed before the handler body runs, so no job code ever
 * touches an unvalidated payload.
 */
import type { Job, Queue, WorkOptions } from "pg-boss";
import { z } from "zod";
import { errorFields, log } from "../log.js";
import { DEAD_LETTER_QUEUE, type QueueName } from "./types.js";

export interface QueueDefinition {
  name: QueueName | typeof DEAD_LETTER_QUEUE;
  /**
   * Passed to boss.createQueue() on boot (idempotent: ON CONFLICT DO
   * NOTHING) and then boss.updateQueue() (COALESCE-merge), so config changes
   * deploy without manual queue surgery.
   */
  queueOptions: Omit<Queue, "name">;
  /**
   * Passed to boss.work() — `localConcurrency` is SPEC §14.5's per-queue
   * concurrency: N independent workers polling this queue in this process.
   */
  workOptions: WorkOptions;
  handler: (jobs: Job<unknown>[]) => Promise<void>;
}

/**
 * SPEC §14.5: "Retries ×5 exponential, then a dead-letter row plus alert."
 * Exponential backoff from a 15s base (~15s/30s/1m/2m/4m), capped at 15m.
 */
const RETRY_POLICY: Omit<Queue, "name"> = {
  retryLimit: 5,
  retryBackoff: true,
  retryDelay: 15,
  retryDelayMax: 15 * 60,
  deadLetter: DEAD_LETTER_QUEUE,
};

export function defineQueue<S extends z.ZodType>(config: {
  name: QueueName;
  payload: S;
  /** Per-queue worker concurrency in this process (SPEC §14.5). */
  concurrency: number;
  /** Overrides merged over the shared retry policy (e.g. rollup's singleton policy). */
  queueOptions?: Partial<Omit<Queue, "name">>;
  process: (payload: z.output<S>, job: Job<unknown>) => Promise<void>;
}): QueueDefinition {
  return {
    name: config.name,
    queueOptions: { ...RETRY_POLICY, ...config.queueOptions },
    workOptions: { localConcurrency: config.concurrency },
    handler: async (jobs) => {
      // batchSize stays at its default of 1, but the pg-boss v12 handler
      // contract is Job[] — loop so a future batchSize bump can never
      // silently drop jobs.
      for (const job of jobs) {
        const parsed = config.payload.safeParse(job.data ?? {});
        if (!parsed.success) {
          const pretty = z.prettifyError(parsed.error);
          log.error("job payload failed validation", {
            queue: config.name,
            jobId: job.id,
            issues: parsed.error.issues,
          });
          // Throw so pg-boss applies the retry policy and ultimately
          // dead-letters the job — a bad payload must stay visible.
          throw new Error(`${config.name} job ${job.id}: invalid payload — ${pretty}`);
        }
        try {
          await config.process(parsed.data, job);
        } catch (err) {
          // Log with queue/job context, then rethrow so pg-boss marks the
          // job failed and schedules the retry.
          log.error("job failed", {
            queue: config.name,
            jobId: job.id,
            ...errorFields(err),
          });
          throw err;
        }
      }
    },
  };
}
