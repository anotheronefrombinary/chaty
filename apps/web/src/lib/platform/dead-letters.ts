/**
 * Dead-letter webhook/queue view (SPEC §14.5 + §15.4): list the pg-boss
 * `dead_letter` queue and re-enqueue an exhausted job back onto its original
 * queue.
 *
 * ROLE EXCEPTION (documented, same spirit as apps/worker/src/index.ts): the
 * pg-boss "pgboss" schema is platform INFRASTRUCTURE owned by chaty_admin — job
 * rows, not tenant data, never touched by request code, and only chaty_admin has
 * privileges on it. So this ONE console feature reads/writes it through
 * getAdminDb() (the migrations/ops role). It is defensible precisely because the
 * platform console is the god-mode ops surface; there is no tenant context for a
 * dead-lettered job. Every caller passes requirePlatformAdmin first.
 *
 * How pg-boss dead-letters (verified against pg-boss 12.25.1 dist/plans.js): when
 * a job on queue X (deadLetter='dead_letter') exhausts its retries, pg-boss
 * INSERTs a NEW job into the dead_letter queue carrying the original `data`, and
 * crucially sets `source_name` = the ORIGINAL queue name. That is what lets
 * re-enqueue route the payload back to the right queue.
 *
 * Resilience: on a fresh DB the pgboss schema may not exist yet (the worker
 * hasn't booted). to_regclass returns NULL rather than raising, so the list
 * degrades to empty + workerInitialized:false instead of a 500.
 */
import { drizzleOperators } from "@chaty/core";
import { getAdminDb } from "@chaty/db";

/** The shared terminal queue name (mirrors apps/worker DEAD_LETTER_QUEUE). */
export const DEAD_LETTER_QUEUE = "dead_letter";

export interface DeadLetterJob {
  id: string;
  /** The queue this job originally failed on (pg-boss source_name). Null if unknown. */
  sourceQueue: string | null;
  /** pg-boss job state: created | active | completed | ... (the alert log completes it). */
  state: string;
  /** The original payload (ids by construction — safe to show, §14.5). */
  data: unknown;
  /** Retry count on the DLQ job itself (always 0 — the DLQ never retries). */
  retryCount: number;
  /** The original job's exhausted retry count. */
  sourceRetryCount: number | null;
  createdOn: string;
  /** Set once the DLQ alert handler logged it. */
  completedOn: string | null;
  /** Our re-enqueue marker written into the job's output, if re-enqueued from here. */
  reenqueuedAt: string | null;
  reenqueuedTo: string | null;
  /**
   * WHY the original job failed — the serialize-error {name, message} pg-boss
   * copied into the dead-letter job's `output` when it exhausted retries. This is
   * what makes a DLQ row debuggable ("was it a timeout, a bad payload, a DB
   * error?") instead of an opaque payload dump. Null when unknown (e.g. a
   * force-terminal job carrying no error, or a pre-fix legacy row).
   */
  failureReason: { message: string; name: string | null } | null;
}

export interface DeadLetterListResult {
  /** false when the pgboss schema doesn't exist yet (worker never booted). */
  workerInitialized: boolean;
  jobs: DeadLetterJob[];
}

type DlqSqlRow = {
  id: string;
  source_name: string | null;
  state: string;
  data: unknown;
  retry_count: number | string;
  source_retry_count: number | string | null;
  created_on: string | Date;
  completed_on: string | Date | null;
  output: unknown;
};

function iso(v: string | Date | null | undefined): string | null {
  if (v == null) return null;
  return v instanceof Date ? v.toISOString() : String(v);
}

function reenqueueMarker(output: unknown): { at: string | null; to: string | null } {
  if (output && typeof output === "object") {
    const o = output as Record<string, unknown>;
    const at = typeof o.reenqueued_at === "string" ? o.reenqueued_at : null;
    const to = typeof o.reenqueued_to === "string" ? o.reenqueued_to : null;
    return { at, to };
  }
  return { at: null, to: null };
}

/**
 * Extract the failure reason from a dead-letter job's `output`. When a job
 * exhausts retries, pg-boss copies the original job's failure `output` (a
 * serialize-error object, shape {name, message, stack, …}) into the new
 * dead_letter job's output (verified in pg-boss 12.25.1 dist/plans.js
 * `failJobsBody` → `dlq_jobs`). Re-enqueue MERGES its marker into that same
 * output (|| jsonb) so the error keys survive; this reads them back.
 */
export function failureReason(output: unknown): { message: string; name: string | null } | null {
  if (!output || typeof output !== "object" || Array.isArray(output)) return null;
  const o = output as Record<string, unknown>;
  const message = typeof o.message === "string" && o.message.trim() !== "" ? o.message : null;
  const name = typeof o.name === "string" && o.name.trim() !== "" ? o.name : null;
  if (!message && !name) return null;
  return { message: message ?? name!, name };
}

/**
 * List recent dead-lettered jobs (most recent first). Includes already-alerted
 * (state=completed) rows on purpose — "completed" here means the alert was
 * logged, NOT that the work succeeded; those are exactly the jobs an operator
 * may want to re-drive.
 */
export async function listDeadLetters(limit = 100): Promise<DeadLetterListResult> {
  const { sql } = drizzleOperators();
  const capped = Math.min(Math.max(1, Math.trunc(limit)), 500);
  const db = getAdminDb();

  const exists = await db.execute<{ reg: string | null }>(
    sql`select to_regclass('pgboss.job') as reg`,
  );
  if (!exists.rows[0]?.reg) {
    return { workerInitialized: false, jobs: [] };
  }

  const res = await db.execute<DlqSqlRow>(sql`
    select id, source_name, state, data, retry_count, source_retry_count,
           created_on, completed_on, output
    from pgboss.job
    where name = ${DEAD_LETTER_QUEUE}
    order by created_on desc
    limit ${capped}
  `);

  const jobs = (res.rows as DlqSqlRow[]).map((r): DeadLetterJob => {
    const marker = reenqueueMarker(r.output);
    return {
      id: r.id,
      sourceQueue: r.source_name,
      state: r.state,
      data: r.data,
      retryCount: Number(r.retry_count ?? 0),
      sourceRetryCount:
        r.source_retry_count == null ? null : Number(r.source_retry_count),
      createdOn: iso(r.created_on)!,
      completedOn: iso(r.completed_on),
      reenqueuedAt: marker.at,
      reenqueuedTo: marker.to,
      failureReason: failureReason(r.output),
    };
  });
  return { workerInitialized: true, jobs };
}

export type ReenqueueResult =
  | { ok: true; newJobId: string; queue: string }
  | { ok: false; reason: "not_found" | "no_source_queue" | "queue_missing" };

/**
 * Re-enqueue a dead-lettered job onto its original queue. Copies the payload and
 * the target queue's current retry policy (retry_limit/delay/backoff, expiry,
 * retention, and its own deadLetter) from pgboss.queue — mirroring what
 * boss.send() would apply — so a re-driven job behaves exactly like a fresh one
 * and can re-dead-letter if it fails again. Writes a marker into the DLQ job's
 * `output` so the list can show it was re-enqueued (and by which queue).
 *
 * Safe to repeat: the downstream handlers are idempotent by construction
 * (webhook_events insert-first + ledger_purchase_ref for the money path; sync/
 * ingest are upserts), so a double re-enqueue never double-applies.
 */
export async function reenqueueDeadLetter(jobId: string): Promise<ReenqueueResult> {
  const { sql } = drizzleOperators();
  const db = getAdminDb();

  const exists = await db.execute<{ reg: string | null }>(
    sql`select to_regclass('pgboss.job') as reg`,
  );
  if (!exists.rows[0]?.reg) return { ok: false, reason: "not_found" };

  return db.transaction(async (tx) => {
    const jobRes = await tx.execute<{ source_name: string | null }>(sql`
      select source_name from pgboss.job
      where id = ${jobId} and name = ${DEAD_LETTER_QUEUE}
    `);
    const job = jobRes.rows[0];
    if (!job) return { ok: false, reason: "not_found" } as const;
    if (!job.source_name) return { ok: false, reason: "no_source_queue" } as const;

    // Target queue must still exist (it was registered at worker boot).
    const qRes = await tx.execute<{ name: string }>(sql`
      select name from pgboss.queue where name = ${job.source_name}
    `);
    if (qRes.rows.length === 0) return { ok: false, reason: "queue_missing" } as const;

    const insRes = await tx.execute<{ id: string }>(sql`
      insert into pgboss.job (
        name, data, priority,
        retry_limit, retry_delay, retry_backoff, retry_delay_max,
        expire_seconds, keep_until, deletion_seconds, dead_letter, policy
      )
      select
        q.name, dlq.data, 0,
        q.retry_limit, q.retry_delay, q.retry_backoff, q.retry_delay_max,
        q.expire_seconds,
        now() + (q.retention_seconds * interval '1 second'),
        q.deletion_seconds, q.dead_letter, q.policy
      from pgboss.job dlq
      join pgboss.queue q on q.name = dlq.source_name
      where dlq.id = ${jobId} and dlq.name = ${DEAD_LETTER_QUEUE}
      returning id
    `);
    const newId = insRes.rows[0]?.id;
    if (!newId) return { ok: false, reason: "not_found" } as const;

    // MERGE the marker into the existing output (|| jsonb) rather than replacing
    // it, so the original failure error pg-boss stored there (name/message/stack)
    // survives — the list still shows WHY it failed after a re-enqueue.
    await tx.execute(sql`
      update pgboss.job
         set output = coalesce(output, '{}'::jsonb) || jsonb_build_object(
               'reenqueued_at', now(),
               'reenqueued_to', ${job.source_name}::text,
               'new_job_id', ${newId}::text
             )
       where id = ${jobId} and name = ${DEAD_LETTER_QUEUE}
    `);

    return { ok: true, newJobId: newId, queue: job.source_name } as const;
  });
}
