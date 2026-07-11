/**
 * Applies ./drizzle migrations.
 *
 *   pnpm --filter @chaty/db migrate           → dev db   (DATABASE_URL_ADMIN)
 *   pnpm --filter @chaty/db migrate -- --test → test db  (DATABASE_URL_TEST)
 *
 * Always runs as the admin role — chaty_app must never own DDL, and the
 * cluster's ALTER DEFAULT PRIVILEGES (infra/postgres/init) grants
 * chaty_app/chaty_ops CRUD on everything chaty_admin creates.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { requireEnv } from "./env";

const isTest = process.argv.includes("--test");
const url = requireEnv(isTest ? "DATABASE_URL_TEST" : "DATABASE_URL_ADMIN");

const here = path.dirname(fileURLToPath(import.meta.url));
const migrationsFolder = path.resolve(here, "../drizzle");

/**
 * ONLINE-SAFE MIGRATION DISCIPLINE (audit: migration 0005 took an UNBOUNDED
 * ACCESS EXCLUSIVE lock and could freeze the LIVE app). Drizzle runs every
 * pending migration inside ONE transaction, so a DDL statement that blocks on a
 * lock would otherwise queue there indefinitely — and, holding that lock's
 * queue, block the app's own reads/writes behind it.
 *
 * We bound the migration connection at the session level via the libpq startup
 * `options` (applied to EVERY connection this pool opens, independent of
 * connect/release ordering):
 *   - lock_timeout: a DDL that cannot acquire its lock within this window FAILS
 *     FAST (55P03) instead of freezing the app — the whole migration aborts and
 *     rolls back cleanly, to be retried in a calmer moment. THIS is the fix for
 *     the 0005 finding.
 *   - statement_timeout: a runaway statement (e.g. a backfill/index build on a
 *     table that has grown far larger than expected) aborts rather than running
 *     unbounded. Generous so a legitimate build on a moderate table completes;
 *     grow it deliberately for a known-heavy migration.
 * Prefer CREATE INDEX CONCURRENTLY for a large populated table — but drizzle's
 * migrator wraps the batch in a transaction, where CONCURRENTLY is illegal, so
 * plain CREATE INDEX (guarded by these timeouts) is the pattern here; keep each
 * migration's populated-table DDL small.
 */
const LOCK_TIMEOUT_MS = 5_000;
const STATEMENT_TIMEOUT_MS = 300_000;

const pool = new pg.Pool({
  connectionString: url,
  max: 1,
  options: `-c lock_timeout=${LOCK_TIMEOUT_MS} -c statement_timeout=${STATEMENT_TIMEOUT_MS}`,
});
try {
  await migrate(drizzle(pool), { migrationsFolder });
  console.log(
    `migrations applied to ${isTest ? "DATABASE_URL_TEST" : "DATABASE_URL_ADMIN"} from ${migrationsFolder} ` +
      `(lock_timeout=${LOCK_TIMEOUT_MS}ms, statement_timeout=${STATEMENT_TIMEOUT_MS}ms)`,
  );
} finally {
  await pool.end();
}
