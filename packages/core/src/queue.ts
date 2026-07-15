/**
 * Job enqueue helper — the producer side of the worker's pg-boss queues.
 *
 * ROLE EXCEPTION (documented per SPEC §3, mirroring apps/worker/src/index.ts):
 * pg-boss connects with DATABASE_URL_ADMIN (role chaty_admin). Its "pgboss"
 * schema is queue plumbing — platform infrastructure, not tenant data: it
 * holds no tenant-owned tables and is never queried by request code. Job
 * payloads carry ids only (tenantId/documentId), never bodies or PII, so
 * nothing tenant-readable ever lives in pg-boss rows. All *domain* access
 * still goes through withTenant on the RLS-bound app role.
 *
 * Payload contract: @chaty/worker's zod schemas (apps/worker/src/jobs/types.ts)
 * are the authoritative boundary — every handler re-validates before running.
 * They are NOT importable from here (core → worker would invert the workspace
 * dependency: worker depends on core), so this module re-declares the payload
 * schema for each queue it produces to. The worker's ingestPayloadSchema is a
 * field-for-field superset (identical strictObject { tenantId, documentId }),
 * so anything this module sends parses cleanly on the consumer side. If the
 * worker schema ever gains fields, they must be optional there or added here.
 */
import { PgBoss, type SendOptions } from "pg-boss";
import { z } from "zod";

/**
 * ingest — one job per document: fetch/crawl → chunk → embed → store
 * (SPEC §7.1). Mirrors apps/worker/src/jobs/types.ts ingestPayloadSchema.
 */
export const ingestJobPayloadSchema = z.strictObject({
  tenantId: z.uuid(),
  documentId: z.uuid(),
});
export type IngestJobPayload = z.output<typeof ingestJobPayloadSchema>;

/**
 * sync — one full mark-and-sweep catalog sync for ONE connection (SPEC §11.2).
 * The admin "Sync now" button produces this with trigger:'manual'. Mirrors
 * apps/worker/src/jobs/types.ts syncConnectionPayloadSchema (a field-for-field
 * superset there re-validates it on the consumer side). trigger defaults to
 * 'manual' since this producer only serves the manual button; the nightly
 * fan-out enqueues 'nightly' from inside the worker.
 */
export const syncJobPayloadSchema = z.strictObject({
  tenantId: z.uuid(),
  connectionId: z.uuid(),
  platform: z.enum(["woocommerce", "shopify", "cscart"]),
  trigger: z.enum(["nightly", "manual"]).default("manual"),
});
export type SyncJobPayload = z.output<typeof syncJobPayloadSchema>;

/**
 * catalog_translate — one machine-translation refresh for ONE catalog entity
 * (§5). Enqueued best-effort post-commit by the catalog write paths. Mirrors
 * apps/worker/src/jobs/types.ts catalogTranslatePayloadSchema's entity arm (a
 * superset union there re-validates it on the consumer side).
 */
export const catalogTranslateJobPayloadSchema = z.strictObject({
  tenantId: z.uuid(),
  entityType: z.enum(["product", "category", "brand", "promotion"]),
  entityId: z.uuid(),
});
export type CatalogTranslateJobPayload = z.output<typeof catalogTranslateJobPayloadSchema>;

/** Queues this package may produce to, with their payload schemas. */
const PRODUCER_SCHEMAS = {
  ingest: ingestJobPayloadSchema,
  sync: syncJobPayloadSchema,
  catalog_translate: catalogTranslateJobPayloadSchema,
} as const;

export type ProducerQueueName = keyof typeof PRODUCER_SCHEMAS;
export type ProducerPayload<Q extends ProducerQueueName> = z.output<
  (typeof PRODUCER_SCHEMAS)[Q]
>;

/**
 * Shared dead-letter queue name (SPEC §14.5) — must match
 * apps/worker/src/jobs/types.ts DEAD_LETTER_QUEUE.
 */
const DEAD_LETTER_QUEUE = "dead_letter";

/**
 * SPEC §14.5 retry policy, identical to the worker's defineQueue RETRY_POLICY:
 * ×5 exponential from a 15s base, capped at 15m, then dead-letter. Applied
 * when THIS process is the first to create a queue (createQueue is ON
 * CONFLICT DO NOTHING, so an existing queue is never modified here; the
 * worker's boot-time updateQueue remains the config authority).
 */
const RETRY_POLICY = {
  retryLimit: 5,
  retryBackoff: true,
  retryDelay: 15,
  retryDelayMax: 15 * 60,
  deadLetter: DEAD_LETTER_QUEUE,
} as const;

let bossPromise: Promise<PgBoss> | undefined;
const ensuredQueues = new Set<string>();

/**
 * Lazy producer singleton. supervise/schedule are OFF — maintenance,
 * monitoring, and cron are the worker's job; this instance only inserts job
 * rows. start() still runs pg-boss's own schema migrations when needed
 * (same pinned pg-boss version as the worker, so this is a no-op in every
 * deployed topology and a convenience in fresh ones).
 */
function getProducer(): Promise<PgBoss> {
  if (!bossPromise) {
    bossPromise = (async () => {
      const connectionString = process.env["DATABASE_URL_ADMIN"];
      if (!connectionString) {
        throw new Error(
          "@chaty/core/queue: DATABASE_URL_ADMIN is not set — load /var/chaty/.env before enqueueing jobs.",
        );
      }
      const boss = new PgBoss({
        connectionString,
        schema: "pgboss",
        application_name: "chaty-producer",
        // Producer-only: small pool, no supervision/cron loops in web procs.
        max: 2,
        supervise: false,
        schedule: false,
      });
      // Must be handled or the EventEmitter would crash the process.
      boss.on("error", (error) => {
        console.error("@chaty/core/queue pg-boss error:", error);
      });
      await boss.start();
      return boss;
    })().catch((error: unknown) => {
      // Failed boot must not poison every later send with a stale rejection.
      bossPromise = undefined;
      throw error instanceof Error ? error : new Error(String(error));
    });
  }
  return bossPromise;
}

/**
 * pg-boss 12 requires the queue row to exist before send(). The worker
 * creates all queues on boot; this covers the fresh-database window (and
 * tests) where a producer runs first. createQueue is idempotent (ON CONFLICT
 * DO NOTHING). The dead-letter queue must exist before any queue that
 * references it — pg-boss validates the target at creation time.
 */
async function ensureQueue(boss: PgBoss, queue: string): Promise<void> {
  if (ensuredQueues.has(queue)) return;
  await boss.createQueue(DEAD_LETTER_QUEUE, {
    retryLimit: 0,
    retryBackoff: false,
    retryDelay: 0,
  });
  await boss.createQueue(queue, { ...RETRY_POLICY });
  ensuredQueues.add(queue);
}

/**
 * Enqueue one job. The payload is zod-validated here (producer boundary) and
 * re-validated by the worker's handler (consumer boundary). Returns the
 * pg-boss job id (null only under opt-in throttle/singleton options).
 *
 * Call AFTER the transaction that created the referenced rows has committed —
 * the job payload carries ids, and a job that lands before its document row
 * is visible will fail and burn retries.
 */
export async function sendJob<Q extends ProducerQueueName>(
  queue: Q,
  payload: ProducerPayload<Q>,
  options?: SendOptions,
): Promise<string | null> {
  const data = PRODUCER_SCHEMAS[queue].parse(payload);
  const boss = await getProducer();
  await ensureQueue(boss, queue);
  return boss.send(queue, data, options ?? {});
}

/**
 * Close the producer's pool (tests, CLI scripts, shutdown hooks). Safe to
 * call when nothing was ever started; the singleton re-initializes on the
 * next sendJob.
 */
export async function closeQueueProducer(): Promise<void> {
  const pending = bossPromise;
  bossPromise = undefined;
  ensuredQueues.clear();
  if (!pending) return;
  try {
    const boss = await pending;
    await boss.stop({ graceful: true, timeout: 5_000 });
  } catch {
    // Producer never came up — nothing to close.
  }
}
