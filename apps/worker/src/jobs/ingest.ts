/**
 * ingest queue — SPEC §7.1: one job per document, doing fetch/crawl →
 * chunk → embed → store as a single unit (§14.5). The pipeline itself lives
 * in @chaty/core/ingest (ingestDocument); every DB step in there runs inside
 * withTenant(payload.tenantId) on the RLS-bound app role.
 *
 * Failure semantics: ingestDocument marks the document row failed with an
 * admin-facing hint either way, but only PERMANENT failures (scanned PDF, no
 * crawlable pages, …) resolve the job — transient errors are rethrown so the
 * §14.5 retry policy (×5 exponential → dead-letter) gets its chance.
 *
 * Weekly re-crawl (SPEC §7.1 "URL documents re-crawl weekly plus a manual
 * Refresh button"): src/index.ts schedules { trigger: "recrawl" } on THIS
 * queue every Monday 04:00 UTC. That job fans out one normal per-document
 * job per synced url document across all tenants. Discovery is the
 * documented §3 rollup-style BYPASSRLS exception: it reads only (tenant_id,
 * document_id) pairs — the actual per-tenant ingest work then runs through
 * withTenant like every other job.
 */
import { ingestDocument } from "@chaty/core/ingest";
import { dangerouslyCrossTenantDb } from "@chaty/db";
import { z } from "zod";
import { log } from "../log.js";
import { defineQueue } from "./define.js";
import { QUEUES, ingestPayloadSchema, type IngestDocumentPayload } from "./types.js";

/** Mondays 04:00 UTC — scheduled in src/index.ts next to the rollup cron. */
export const INGEST_RECRAWL_CRON = "0 4 * * 1";

/**
 * How the recrawl fan-out enqueues per-document jobs. src/index.ts injects
 * the live boss instance's send() on boot (the handler cannot import it —
 * the instance is created there); tests inject a spy.
 */
export type EnqueueIngestJob = (payload: IngestDocumentPayload) => Promise<string | null>;

let enqueueIngestJob: EnqueueIngestJob | null = null;

export function setIngestEnqueuer(enqueue: EnqueueIngestJob): void {
  enqueueIngestJob = enqueue;
}

const recrawlRowSchema = z.strictObject({
  tenant_id: z.uuid(),
  document_id: z.uuid(),
});

/** Minimal cross-tenant read surface — injectable so tests need no ops role. */
export interface RecrawlDb {
  execute(query: string): Promise<{ rows: unknown[] }>;
}

export interface RecrawlResult {
  documentsFound: number;
  enqueued: number;
}

/**
 * Fan out the weekly re-crawl: every synced url document, across all
 * tenants, gets one ordinary { tenantId, documentId } ingest job. Documents
 * currently pending/syncing/failed are skipped — pending/syncing ones are
 * already in flight, and failed ones stay failed until an admin fixes the
 * source and hits Refresh (re-crawling a known-bad URL weekly just burns
 * fetches).
 */
export async function runWeeklyRecrawl(
  enqueue: EnqueueIngestJob,
  db: RecrawlDb = dangerouslyCrossTenantDb(),
): Promise<RecrawlResult> {
  // ROLE NOTE (SPEC §3 item 3): genuinely cross-tenant discovery — ids only,
  // no content columns. Everything downstream runs withTenant on the app role.
  const result = await db.execute(`
    select tenant_id::text as tenant_id,
           id::text        as document_id
      from documents
     where type = 'url'
       and status = 'synced'
     order by tenant_id, id
  `);

  let enqueued = 0;
  for (const raw of result.rows) {
    const row = recrawlRowSchema.parse(raw);
    await enqueue({ tenantId: row.tenant_id, documentId: row.document_id });
    enqueued++;
  }
  return { documentsFound: result.rows.length, enqueued };
}

export const ingestQueue = defineQueue({
  name: QUEUES.ingest,
  payload: ingestPayloadSchema,
  // SPEC §14.5 — a 50-page crawl must never head-of-line-block webhooks.
  concurrency: 2,
  process: async (payload, job) => {
    if ("trigger" in payload) {
      const enqueue = enqueueIngestJob;
      if (enqueue === null) {
        // Boot wiring bug — retry/dead-letter keeps it loudly visible.
        throw new Error(
          "ingest recrawl job ran before setIngestEnqueuer() — src/index.ts must wire the boss instance on boot",
        );
      }
      const result = await runWeeklyRecrawl(enqueue);
      log.info("weekly url re-crawl fan-out complete (SPEC §7.1)", {
        queue: QUEUES.ingest,
        jobId: job.id,
        ...result,
      });
      return;
    }

    const result = await ingestDocument(payload.tenantId, payload.documentId);
    const fields = {
      queue: QUEUES.ingest,
      jobId: job.id,
      tenantId: payload.tenantId,
      documentId: payload.documentId,
      status: result.status,
      chunks: result.chunks,
      embedded: result.embedded,
      ...(result.crawl !== undefined ? { crawl: result.crawl } : {}),
      ...(result.error !== undefined ? { hint: result.error } : {}),
    };
    if (result.status === "synced") {
      log.info("document ingested", fields);
    } else {
      // failed (permanent — job resolves; document.error carries the hint)
      // or skipped (document deleted / catalog type).
      log.warn(`document ingest ${result.status}`, fields);
    }
  },
});
