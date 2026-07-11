/**
 * chaty worker — pg-boss 12 job runner (SPEC §14.5).
 *
 * Queue topology: five job classes (ingest, sync, webhook, analysis, rollup)
 * as separate queues with per-queue concurrency so a 50-page crawl can never
 * head-of-line-block a Stripe webhook, plus a shared dead-letter queue.
 *
 * ROLE EXCEPTION (documented per SPEC §3): pg-boss itself connects with
 * DATABASE_URL_ADMIN (role chaty_admin). Its "pgboss" schema holds queue
 * plumbing — job rows, schedules, subscriptions — which is platform
 * infrastructure, not tenant data: it contains no tenant-owned tables, is
 * never queried by request code, and pg-boss must own DDL to run its own
 * migrations on start(). Domain access from handlers still follows the iron
 * rules: per-tenant work runs inside withTenant() on the RLS-bound app role,
 * and only the genuinely cross-tenant rollup uses the BYPASSRLS ops role.
 *
 * Boot flags:
 *   --boot-check   start, migrate pg-boss, create queues, register workers
 *                  and the rollup schedule, log health, then exit 0 — used
 *                  by CI/deploy smoke checks.
 */
import { closePools } from "@chaty/db";
import { PgBoss } from "pg-boss";
import { loadEnv, requireEnv } from "./env.js";
import { ALLOWANCE_SWEEP_CRON } from "./jobs/allowance.js";
import { ANALYSIS_SWEEP_CRON, setAnalysisEnqueuer } from "./jobs/analysis.js";
import { INGEST_RECRAWL_CRON, setIngestEnqueuer } from "./jobs/ingest.js";
import { queueRegistry } from "./jobs/registry.js";
import { ROLLUP_CRON } from "./jobs/rollup.js";
import { SYNC_NIGHTLY_CRON, setSyncEnqueuer } from "./jobs/sync.js";
import {
  QUEUES,
  type AllowancePayload,
  type AnalysisPayload,
  type IngestPayload,
  type RollupPayload,
  type SyncPayload,
} from "./jobs/types.js";
import { errorFields, log } from "./log.js";

/** Grace window for in-flight jobs on SIGTERM/SIGINT before a hard stop. */
const SHUTDOWN_TIMEOUT_MS = 30_000;

let shuttingDown = false;

async function shutdown(boss: PgBoss, reason: string): Promise<never> {
  shuttingDown = true;
  let exitCode = 0;
  log.info("worker shutting down", { reason, gracefulTimeoutMs: SHUTDOWN_TIMEOUT_MS });
  try {
    // Resolves once workers have drained (or the timeout forces the issue)
    // and pg-boss has closed its own pool.
    await boss.stop({ graceful: true, timeout: SHUTDOWN_TIMEOUT_MS });
  } catch (err) {
    log.error("pg-boss stop failed", errorFields(err));
    exitCode = 1;
  }
  try {
    // Pools @chaty/db opened for handlers (the rollup's ops pool).
    await closePools();
  } catch (err) {
    log.error("closing db pools failed", errorFields(err));
    exitCode = 1;
  }
  log.info("worker stopped", { reason, exitCode });
  process.exit(exitCode);
}

function installProcessHandlers(boss: PgBoss): void {
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.on(signal, () => {
      if (shuttingDown) {
        log.warn("second signal during shutdown — exiting immediately", { signal });
        process.exit(130);
      }
      void shutdown(boss, signal);
    });
  }

  // Crash-safe by policy: after an unhandled rejection or exception the
  // process state is unknown — log structured context and exit non-zero so
  // the supervisor (systemd/compose) restarts a clean instance.
  process.on("unhandledRejection", (reason) => {
    log.error("unhandled promise rejection — exiting for supervisor restart", errorFields(reason));
    process.exit(1);
  });
  process.on("uncaughtException", (err) => {
    log.error("uncaught exception — exiting for supervisor restart", errorFields(err));
    process.exit(1);
  });
}

async function main(): Promise<void> {
  loadEnv();
  const bootCheck = process.argv.includes("--boot-check");

  const boss = new PgBoss({
    connectionString: requireEnv("DATABASE_URL_ADMIN"),
    schema: "pgboss",
    application_name: "chaty-worker",
  });

  // pg-boss maintenance/polling errors (not job failures) — must be
  // handled or the EventEmitter would crash the process.
  boss.on("error", (error) => {
    log.error("pg-boss error", errorFields(error));
  });
  boss.on("warning", (warning) => {
    log.warn("pg-boss warning", { warning });
  });

  installProcessHandlers(boss);

  await boss.start();

  for (const queue of queueRegistry) {
    // createQueue is idempotent (ON CONFLICT DO NOTHING); updateQueue then
    // COALESCE-merges the current options so retry-policy changes actually
    // deploy on restart instead of being frozen at first creation.
    // policy/partition are create-time-only and excluded from updates.
    const { policy: _policy, partition: _partition, ...updatable } = queue.queueOptions;
    await boss.createQueue(queue.name, queue.queueOptions);
    await boss.updateQueue(queue.name, updatable);
  }

  for (const queue of queueRegistry) {
    await boss.work(queue.name, queue.workOptions, queue.handler);
  }

  // Nightly credit reconciliation (SPEC §5.6) at 03:00 UTC. schedule() is an
  // upsert keyed by queue, so reboots converge on this one schedule.
  await boss.schedule(QUEUES.rollup, ROLLUP_CRON, { trigger: "cron" } satisfies RollupPayload, {
    tz: "UTC",
  });

  // Weekly url re-crawl (SPEC §7.1) Mondays 04:00 UTC: a marker job on the
  // ingest queue whose handler fans out per-document jobs — it needs this
  // boss instance's send() to do so (jobs/ingest.ts).
  setIngestEnqueuer((payload) => boss.send(QUEUES.ingest, payload));
  await boss.schedule(
    QUEUES.ingest,
    INGEST_RECRAWL_CRON,
    { trigger: "recrawl" } satisfies IngestPayload,
    { tz: "UTC" },
  );

  // Idle-conversation analysis sweep (SPEC §11.4) every 5 minutes: a marker job
  // on the analysis queue whose handler discovers idle conversations and fans
  // out one per-conversation analysis job each (jobs/analysis.ts).
  setAnalysisEnqueuer((payload) => boss.send(QUEUES.analysis, payload));
  await boss.schedule(
    QUEUES.analysis,
    ANALYSIS_SWEEP_CRON,
    { trigger: "sweep" } satisfies AnalysisPayload,
    { tz: "UTC" },
  );

  // Nightly full catalog sync (SPEC §11.2) at 02:30 UTC: a marker job on the
  // sync queue whose handler discovers active catalog_connections and fans out
  // one per-connection sync job each (jobs/sync.ts). "Sync now" enqueues a
  // per-connection { trigger:'manual' } job directly (@chaty/core sendJob).
  setSyncEnqueuer((payload) => boss.send(QUEUES.sync, payload));
  await boss.schedule(
    QUEUES.sync,
    SYNC_NIGHTLY_CRON,
    { trigger: "nightly-sweep" } satisfies SyncPayload,
    { tz: "UTC" },
  );

  // Monthly plan-credit allowance sweep (SPEC §11.5) daily at 00:15 UTC: the
  // handler calls @chaty/core grantAllowancesDue() directly (self-contained, no
  // fan-out enqueuer) — idempotent per calendar month via the
  // allowance_granted_period marker, so a daily run never double-grants.
  await boss.schedule(
    QUEUES.allowance,
    ALLOWANCE_SWEEP_CRON,
    { trigger: "monthly-sweep" } satisfies AllowancePayload,
    { tz: "UTC" },
  );

  log.info("chaty worker up", {
    queues: queueRegistry.map((q) => ({
      name: q.name,
      concurrency: q.workOptions.localConcurrency ?? 1,
    })),
    schedules: [
      { queue: QUEUES.rollup, cron: ROLLUP_CRON, tz: "UTC" },
      { queue: QUEUES.ingest, cron: INGEST_RECRAWL_CRON, tz: "UTC" },
      { queue: QUEUES.analysis, cron: ANALYSIS_SWEEP_CRON, tz: "UTC" },
      { queue: QUEUES.sync, cron: SYNC_NIGHTLY_CRON, tz: "UTC" },
      { queue: QUEUES.allowance, cron: ALLOWANCE_SWEEP_CRON, tz: "UTC" },
    ],
    pgbossSchemaVersion: await boss.schemaVersion(),
    node: process.version,
    pid: process.pid,
  });

  if (bootCheck) {
    await shutdown(boss, "boot-check complete");
  }
}

try {
  await main();
} catch (err) {
  log.error("worker failed to start", errorFields(err));
  process.exit(1);
}
