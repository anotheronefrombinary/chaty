/**
 * @chaty/db — pools, drizzle instances, and the ONE sanctioned tenant query
 * path: withTenant(tenantId, fn).
 *
 * Three roles (SPEC §3 / CLAUDE.md iron rule 3):
 *  - DATABASE_URL       → chaty_app   (RLS-bound; ALL request/service code)
 *  - DATABASE_URL_ADMIN → chaty_admin (migrations/seed only)
 *  - DATABASE_URL_OPS   → chaty_ops   (BYPASSRLS; genuinely cross-tenant jobs
 *                                      only — exported as
 *                                      dangerouslyCrossTenantDb so misuse is
 *                                      visible in review)
 *
 * This module reads process.env lazily (first use) and loads no dotenv itself:
 * apps load their own env (Next.js does it natively; CLI scripts in this
 * package import ./env.js).
 */
import { sql } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import pg from "pg";
import { z } from "zod";
import * as appSchema from "./schema";
import * as authSchema from "./auth-schema";

export * from "./schema";
export * from "./auth-schema";

export const schema = { ...appSchema, ...authSchema };

export type Db = NodePgDatabase<typeof schema>;
/** The transaction handle withTenant hands to its callback. */
export type TenantTx = Parameters<Parameters<Db["transaction"]>[0]>[0];

interface Handle {
  pool: pg.Pool;
  db: Db;
}

const handles = new Map<string, Handle>();

function getHandle(envVar: "DATABASE_URL" | "DATABASE_URL_ADMIN" | "DATABASE_URL_OPS"): Handle {
  const existing = handles.get(envVar);
  if (existing) return existing;
  const url = process.env[envVar];
  if (!url) {
    throw new Error(
      `@chaty/db: environment variable ${envVar} is not set — load /var/chaty/.env (dotenv) before using the database.`,
    );
  }
  const pool = new pg.Pool({ connectionString: url });
  const handle: Handle = { pool, db: drizzle(pool, { schema }) };
  handles.set(envVar, handle);
  return handle;
}

/**
 * RLS-bound app database (role chaty_app). Do NOT query tenant-owned tables
 * on this handle directly — use withTenant. Direct use is only legitimate for
 * non-tenant tables (tenants lookup by public_key/slug, better-auth tables).
 */
export function getAppDb(): Db {
  return getHandle("DATABASE_URL").db;
}

/** Migration/seed database (role chaty_admin). Never request handlers. */
export function getAdminDb(): Db {
  return getHandle("DATABASE_URL_ADMIN").db;
}

/**
 * BYPASSRLS ops database (role chaty_ops) — the name is deliberately alarming.
 * Legitimate uses ONLY: nightly reconciliation, tenant_daily rollups, platform
 * analytics (SPEC §3 item 3). Never request handlers, never per-tenant jobs —
 * those run inside withTenant like everything else. Every call site must
 * survive the question "why does this need to read every tenant's rows?".
 */
export function dangerouslyCrossTenantDb(): Db {
  return getHandle("DATABASE_URL_OPS").db;
}

const tenantIdSchema = z.uuid();

/**
 * The only sanctioned query path for tenant-owned data (SPEC §3 item 2).
 *
 * Opens a transaction on the RLS-bound app pool, sets the `app.tenant_id`
 * GUC transaction-locally via parameterized set_config (never string
 * interpolation), then runs `fn(tx)`. Every RLS policy keys on this GUC, so
 * raw sql`` executed through the tx is protected too. Wrap each *unit* of DB
 * work — one tool execute, one message save, one job step — never a whole
 * streamed reply.
 */
export async function withTenant<T>(
  tenantId: string,
  fn: (tx: TenantTx) => Promise<T>,
): Promise<T> {
  const parsed = tenantIdSchema.safeParse(tenantId);
  if (!parsed.success) {
    throw new Error(
      `withTenant: tenantId must be a UUID, received ${JSON.stringify(tenantId)}`,
    );
  }
  return getAppDb().transaction(async (tx) => {
    await tx.execute(
      sql`select set_config('app.tenant_id', ${parsed.data}, true)`,
    );
    return fn(tx);
  });
}

/** Close every pool this process opened (tests, CLI scripts, shutdown hooks). */
export async function closePools(): Promise<void> {
  const open = [...handles.values()];
  handles.clear();
  await Promise.all(open.map((h) => h.pool.end()));
}
