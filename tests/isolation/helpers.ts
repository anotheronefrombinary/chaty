/**
 * Shared plumbing for the isolation suite.
 *
 * Loads /var/chaty/.env, derives the two connection strings this suite runs
 * on, and — critically — points `DATABASE_URL` at the *app-role* chaty_test
 * URL BEFORE any code touches @chaty/db, so `withTenant` (the real, sanctioned
 * query path) runs against the test database as the RLS-bound `chaty_app`
 * role, exactly like production request code.
 *
 *   - admin URL:  DATABASE_URL_TEST verbatim (chaty_admin — superuser; used
 *                 only to migrate/truncate/seed and read pg catalogs).
 *   - app URL:    chaty_app + CHATY_APP_DB_PASSWORD against the same
 *                 host/port/database as DATABASE_URL_TEST.
 *
 * Guard: refuses to run unless DATABASE_URL_TEST names the `chaty_test`
 * database — this suite truncates every table it can see.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { config } from "dotenv";
import pg from "pg";

export const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

config({ path: path.join(REPO_ROOT, ".env"), quiet: true });

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(
      `isolation suite: missing environment variable ${name} — expected it in ${REPO_ROOT}/.env`,
    );
  }
  return value;
}

const adminUrl = new URL(requireEnv("DATABASE_URL_TEST"));
if (adminUrl.pathname !== "/chaty_test") {
  throw new Error(
    `isolation suite: DATABASE_URL_TEST must point at the chaty_test database (got ${adminUrl.pathname}) — refusing to truncate anything else.`,
  );
}

const appUrl = new URL(adminUrl.toString());
appUrl.username = "chaty_app";
appUrl.password = requireEnv("CHATY_APP_DB_PASSWORD");

export const ADMIN_TEST_URL = adminUrl.toString();
export const APP_TEST_URL = appUrl.toString();

// Point @chaty/db's lazy app pool (withTenant / getAppDb) at chaty_test.
process.env.DATABASE_URL = APP_TEST_URL;

let admin: pg.Pool | undefined;
let app: pg.Pool | undefined;

/** chaty_admin (superuser — bypasses RLS): catalogs, truncate, fixture seeding. */
export function adminPool(): pg.Pool {
  admin ??= new pg.Pool({ connectionString: ADMIN_TEST_URL, max: 4 });
  return admin;
}

/** chaty_app (RLS-bound): raw-SQL probes that need dynamic tables/params. */
export function appPool(): pg.Pool {
  app ??= new pg.Pool({ connectionString: APP_TEST_URL, max: 4 });
  return app;
}

/** Close the raw pools opened by this module (per test process). */
export async function closeHelperPools(): Promise<void> {
  const open = [admin, app].filter((p): p is pg.Pool => p !== undefined);
  admin = undefined;
  app = undefined;
  await Promise.all(open.map((p) => p.end()));
}

/**
 * Raw-pg mirror of @chaty/db's withTenant: one pinned client, one
 * transaction, parameterized set_config('app.tenant_id', $1, true).
 * Exists because this package cannot import drizzle-orm's sql template
 * (transitive dep), and the data-driven tests need dynamic table names +
 * parameters. Unlike withTenant it ALWAYS rolls back — probes never persist.
 * `guc` is deliberately typed string (not validated) so the injection tests
 * can exercise the layer below withTenant's zod check.
 */
export async function withGuc<T>(
  pool: pg.Pool,
  guc: string,
  fn: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    await client.query("select set_config('app.tenant_id', $1, true)", [guc]);
    return await fn(client);
  } finally {
    try {
      await client.query("rollback");
    } catch {
      // connection already dead — release below handles it
    }
    client.release();
  }
}

/**
 * Raw-pg mirror of @chaty/db's withUser: one pinned client, one transaction,
 * parameterized set_config('app.user_id', $1, true) — and NO app.tenant_id.
 * Exercises the membership-discovery policy exactly as the app pool sees it.
 * Always rolls back; `userId` deliberately unvalidated (probes the SQL layer).
 */
export async function withUserGuc<T>(
  pool: pg.Pool,
  userId: string,
  fn: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    await client.query("select set_config('app.user_id', $1, true)", [userId]);
    return await fn(client);
  } finally {
    try {
      await client.query("rollback");
    } catch {
      // connection already dead — release below handles it
    }
    client.release();
  }
}

/**
 * Walks err.cause chains (drizzle 0.45 wraps pg errors in DrizzleQueryError)
 * and returns the first Postgres SQLSTATE found, or undefined.
 */
export function pgErrorCode(err: unknown): string | undefined {
  let current: unknown = err;
  while (current instanceof Error) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) return code;
    current = current.cause;
  }
  return undefined;
}

/** Full message text across the cause chain, for assertion diagnostics. */
export function errorChainText(err: unknown): string {
  const parts: string[] = [];
  let current: unknown = err;
  while (current instanceof Error) {
    parts.push(current.message);
    current = current.cause;
  }
  return parts.join(" <- ") || String(err);
}

/** Quotes a SQL identifier after validating it is a plain lowercase name. */
export function quoteIdent(name: string): string {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) {
    throw new Error(`isolation suite: refusing to quote suspicious identifier ${JSON.stringify(name)}`);
  }
  return `"${name}"`;
}

/** Base tables in schema public that carry a tenant_id column (dynamic discovery). */
export async function discoverTenantTables(pool: pg.Pool): Promise<string[]> {
  const res = await pool.query<{ table_name: string }>(
    `select c.table_name
       from information_schema.columns c
       join information_schema.tables t
         on t.table_schema = c.table_schema and t.table_name = c.table_name
      where c.table_schema = 'public'
        and c.column_name = 'tenant_id'
        and t.table_type = 'BASE TABLE'
      order by c.table_name`,
  );
  return res.rows.map((r) => r.table_name);
}
