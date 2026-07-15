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

type DbEnvVar = "DATABASE_URL" | "DATABASE_URL_ADMIN" | "DATABASE_URL_OPS";

/**
 * Resolved connection-pool tuning for one role's pool. All fields are
 * env-driven with production-safe defaults so the web + worker tiers can be
 * sized against Postgres `max_connections` per deployment without a code change.
 */
export interface PoolTuning {
  /** Max clients this pool holds (pg default 10). Sum across every process ≤ Postgres max_connections. */
  max: number;
  /** Fail-fast on acquisition: reject after this long waiting for a connection (0 = wait forever). */
  connectionTimeoutMillis: number;
  /** Reap idle clients after this long so a burst does not pin connections. */
  idleTimeoutMillis: number;
  /**
   * Per-session `statement_timeout` (ms) applied to EVERY connection in the
   * pool, so a single runaway query is killed by Postgres instead of hanging a
   * web worker forever. undefined = no cap (migrations/cross-tenant sweeps are
   * legitimately long, so only the RLS-bound app pool is capped by default).
   */
  statementTimeoutMs: number | undefined;
}

/** Parse a strictly-positive integer env value; fall back on absent/blank/invalid. */
function envPosInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 ? n : fallback;
}

/** Parse a non-negative integer env value (0 allowed = "disabled"); fall back on absent/blank/invalid. */
function envNonNegInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

const POOL_DEFAULTS = {
  max: 10,
  connectionTimeoutMillis: 10_000,
  idleTimeoutMillis: 10_000,
  /** app pool only; set DB_STATEMENT_TIMEOUT_MS=0 to disable. */
  statementTimeoutMs: 30_000,
} as const;

/**
 * Resolve pool tuning for a role from `env`. Exported so the sizing rules are
 * unit-testable. `statement_timeout` is applied ONLY to the RLS-bound app pool
 * (request/service code) by default — admin migrations and ops cross-tenant
 * sweeps can run long, so they are uncapped unless their own env override is set.
 */
export function poolTuningFor(
  envVar: DbEnvVar,
  env: Record<string, string | undefined> = process.env,
): PoolTuning {
  const tuning: PoolTuning = {
    max: envPosInt(env["DB_POOL_MAX"], POOL_DEFAULTS.max),
    connectionTimeoutMillis: envNonNegInt(
      env["DB_POOL_CONNECTION_TIMEOUT_MS"],
      POOL_DEFAULTS.connectionTimeoutMillis,
    ),
    idleTimeoutMillis: envNonNegInt(env["DB_POOL_IDLE_TIMEOUT_MS"], POOL_DEFAULTS.idleTimeoutMillis),
    statementTimeoutMs: undefined,
  };
  if (envVar === "DATABASE_URL") {
    const st = envNonNegInt(env["DB_STATEMENT_TIMEOUT_MS"], POOL_DEFAULTS.statementTimeoutMs);
    tuning.statementTimeoutMs = st > 0 ? st : undefined;
  }
  return tuning;
}

function getHandle(envVar: DbEnvVar): Handle {
  const existing = handles.get(envVar);
  if (existing) return existing;
  const url = process.env[envVar];
  if (!url) {
    throw new Error(
      `@chaty/db: environment variable ${envVar} is not set — load /var/chaty/.env (dotenv) before using the database.`,
    );
  }
  const tuning = poolTuningFor(envVar);
  const pool = new pg.Pool({
    connectionString: url,
    max: tuning.max,
    connectionTimeoutMillis: tuning.connectionTimeoutMillis,
    idleTimeoutMillis: tuning.idleTimeoutMillis,
    // pg sends statement_timeout as a startup parameter, so it binds every
    // session this pool opens (a runaway query is killed server-side).
    ...(tuning.statementTimeoutMs !== undefined
      ? { statement_timeout: tuning.statementTimeoutMs }
      : {}),
  });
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

/** better-auth user ids are opaque text (not UUIDs) — bound the shape, parameterization does the rest. */
const userIdSchema = z.string().min(1).max(255);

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

/**
 * Pre-tenant membership discovery — the ONLY sanctioned use of the
 * `app.user_id` GUC (auth-hardening backlog; replaces the old BYPASSRLS
 * ops-pool discovery read).
 *
 * Opens a transaction on the RLS-bound app pool and sets `app.user_id`
 * transaction-locally via parameterized set_config. The single policy keyed
 * on this GUC is tenant_members' SELECT-only `tenant_members_self_select`
 * (USING user_id = current_setting('app.user_id', true)), so inside withUser
 * the caller can read exactly its own membership rows and nothing else:
 * every other tenant-owned table still fails closed without app.tenant_id,
 * and writes to tenant_members still require the tenant GUC.
 *
 * `userId` must be the server-side session user id — never client input.
 * Callers must re-verify each discovered tenant under withTenant(candidate)
 * before trusting it (see @chaty/core resolveTenantForUser).
 */
export async function withUser<T>(
  userId: string,
  fn: (tx: TenantTx) => Promise<T>,
): Promise<T> {
  const parsed = userIdSchema.safeParse(userId);
  if (!parsed.success) {
    throw new Error(
      `withUser: userId must be a non-empty string (≤255 chars), received ${JSON.stringify(userId)}`,
    );
  }
  return getAppDb().transaction(async (tx) => {
    await tx.execute(
      sql`select set_config('app.user_id', ${parsed.data}, true)`,
    );
    return fn(tx);
  });
}

/**
 * Provisioning-transaction guard (v1.2 multi-workspace). Call FIRST inside the
 * withTenant(newTenantId, …) transaction that creates a workspace:
 *
 *  1. Takes pg_advisory_xact_lock on a per-user key, so two concurrent
 *     provisioning attempts for the same user serialize; the second acquires
 *     the lock only after the first COMMITs and therefore sees its membership
 *     row. This replaces the pre-v1.2 UNIQUE index on tenant_members(user_id)
 *     as the double-provision race backstop.
 *  2. Sets app.user_id transaction-locally (parameterized set_config), so the
 *     tenant_members_self_select policy makes the caller's OWN membership rows
 *     SELECT-visible for the workspace-count check — the tenant GUC alone only
 *     shows rows of the tenant being created.
 *  3. PRECONDITION (asserted, fail-loud): the transaction must run at READ
 *     COMMITTED. The loser-sees-winner guarantee in (1) relies on per-statement
 *     snapshots: under REPEATABLE READ the snapshot freezes at the tx's FIRST
 *     statement (withTenant's set_config), before this lock blocks, so the
 *     post-lock membership count would miss the winner's committed row and
 *     both provisions would commit. Nothing in the repo changes the default
 *     today; this assert turns any future default_transaction_isolation /
 *     drizzle isolationLevel change into an immediate error instead of a
 *     silent double-provision.
 *
 * userId is always the server-side session user id — never client input.
 */
export async function claimProvisioning(tx: TenantTx, userId: string): Promise<void> {
  const parsed = userIdSchema.safeParse(userId);
  if (!parsed.success) {
    throw new Error(
      `claimProvisioning: userId must be a non-empty string (≤255 chars), received ${JSON.stringify(userId)}`,
    );
  }
  const iso = await tx.execute(
    sql`select current_setting('transaction_isolation') as level`,
  );
  const level = (iso.rows[0] as { level: string }).level;
  if (level !== "read committed") {
    throw new Error(
      `claimProvisioning requires READ COMMITTED (the post-lock membership count must see rows committed while blocked on the advisory lock); transaction_isolation=${level}`,
    );
  }
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${"chaty:provision:" + parsed.data}, 0))`,
  );
  await tx.execute(sql`select set_config('app.user_id', ${parsed.data}, true)`);
}

/**
 * v1.3 §1 category-tree guard. Call FIRST inside EVERY withTenant transaction
 * that structurally mutates a tenant's category tree — create-with-parent,
 * PATCH reparent, deleteCategory's child-reparent, and the §3 sync
 * category-tree upsert alike. Takes pg_advisory_xact_lock on the per-tenant
 * key 'chaty:cattree:<tenantId>' so tree mutations serialize per tenant: the
 * post-lock ancestor re-read sees every committed reparent, making the depth-6
 * cap and no-cycle invariant race-proof. Same READ COMMITTED precondition as
 * claimProvisioning (per-statement snapshots are what make the post-lock
 * re-read see the winner) — asserted fail-loud.
 */
export async function claimCategoryTree(tx: TenantTx, tenantId: string): Promise<void> {
  const parsed = tenantIdSchema.safeParse(tenantId);
  if (!parsed.success) {
    throw new Error(
      `claimCategoryTree: tenantId must be a UUID, received ${JSON.stringify(tenantId)}`,
    );
  }
  const iso = await tx.execute(
    sql`select current_setting('transaction_isolation') as level`,
  );
  const level = (iso.rows[0] as { level: string }).level;
  if (level !== "read committed") {
    throw new Error(
      `claimCategoryTree requires READ COMMITTED (the post-lock ancestor re-read must see rows committed while blocked on the advisory lock); transaction_isolation=${level}`,
    );
  }
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${"chaty:cattree:" + parsed.data}, 0))`,
  );
}

// ---------------------------------------------------------------------------
// §14.1 durable rate limiter — rate_counters (UNLOGGED, non-tenant, no RLS).
// These run on the RLS-bound app pool but touch a table with NO RLS and NO
// tenant_id, so they do NOT open withTenant. chaty_app has CRUD on
// rate_counters via the cluster's ALTER DEFAULT PRIVILEGES.
// ---------------------------------------------------------------------------

export interface RateCounterResult {
  /** count in this fixed window AFTER recording this hit */
  count: number;
  /** true iff count <= limit (the caller is within the cap) */
  allowed: boolean;
  /** hits remaining in the window after this one (never negative) */
  remaining: number;
  limit: number;
  /** ms until the current fixed window expires */
  resetMs: number;
}

/**
 * The §14.1 durable `incrementAndGet(bucket, windowSec, limit)`: atomically
 * record one hit against `bucket` in its current fixed window and report
 * whether it is within `limit`. Backed by the UNLOGGED rate_counters table.
 *
 * Fixed window aligned to the epoch: window_start = floor(now/windowSec)*
 * windowSec, computed in SQL (no app/db clock skew). The whole thing is one
 * INSERT … ON CONFLICT DO UPDATE … RETURNING, so concurrent hits from many
 * processes serialize on the row and never lose a count. Non-tenant: runs on
 * getAppDb() with no tenant GUC.
 *
 * Drop-in for the reliability agent's Postgres-backed RateLimiter (map
 * windowMs → windowSec = windowMs/1000). resetMs mirrors the in-process
 * limiter's field so the RateLimitResult shape stays compatible.
 */
export async function incrementRateCounter(
  bucket: string,
  windowSec: number,
  limit: number,
): Promise<RateCounterResult> {
  return bumpRateCounter(bucket, windowSec, limit, 1);
}

/**
 * Like `incrementRateCounter` but records `amount` hits in one atomic upsert
 * (`count = count + amount`). The §5 translation daily cap counts CHARACTERS,
 * not calls, so it needs to add a whole batch's length at once. `amount` must
 * be an integer ≥ 1.
 */
export async function incrementRateCounterBy(
  bucket: string,
  windowSec: number,
  limit: number,
  amount: number,
): Promise<RateCounterResult> {
  return bumpRateCounter(bucket, windowSec, limit, amount);
}

/** Shared upsert for both rate-counter exports (amount 1 = the classic increment). */
async function bumpRateCounter(
  bucket: string,
  windowSec: number,
  limit: number,
  amount: number,
): Promise<RateCounterResult> {
  if (!Number.isFinite(windowSec) || windowSec <= 0) {
    throw new Error(
      `incrementRateCounter: windowSec must be a positive number, received ${windowSec}`,
    );
  }
  if (!Number.isInteger(amount) || amount < 1) {
    throw new Error(
      `incrementRateCounter: amount must be an integer >= 1, received ${amount}`,
    );
  }
  const res = await getAppDb().execute<{ count: number | string; reset_ms: number | string }>(sql`
    with p as (
      select ${bucket}::text as bucket, ${windowSec}::bigint as win_sec
    ),
    w as (
      select
        p.bucket,
        p.win_sec,
        to_timestamp(floor(extract(epoch from now()) / p.win_sec) * p.win_sec) as window_start
      from p
    )
    insert into rate_counters (bucket, window_start, expires_at, count)
    select w.bucket, w.window_start, w.window_start + make_interval(secs => w.win_sec::int), ${amount}::int
    from w
    on conflict (bucket, window_start) do update set count = rate_counters.count + ${amount}
    returning count, (extract(epoch from (expires_at - now())) * 1000)::bigint as reset_ms
  `);
  const row = res.rows[0];
  const count = Number(row?.count ?? 0);
  const resetMs = Math.max(0, Number(row?.reset_ms ?? 0));
  return {
    count,
    allowed: count <= limit,
    remaining: Math.max(0, limit - count),
    limit,
    resetMs,
  };
}

/**
 * Hourly prune (§14.1): delete every counter whose fixed window has fully
 * elapsed. Correct across mixed window sizes because expiry is stored per row.
 * Call from a scheduled worker job. Returns the number of rows deleted.
 */
export async function pruneRateCounters(): Promise<number> {
  const res = await getAppDb().execute(
    sql`delete from rate_counters where expires_at < now()`,
  );
  return res.rowCount ?? 0;
}

// ---------------------------------------------------------------------------
// §17.3 platform kill switch + §15.4 platform-admin identity — platform-global
// tables (platform_flags / platform_admins), no RLS, no tenant GUC.
// ---------------------------------------------------------------------------

const PLATFORM_PAUSED_KEY = "platform_paused";

/**
 * §17.3 global kill switch. True iff platform_flags.platform_paused is jsonb
 * `true`. Fail-safe: a missing row (e.g. a freshly-truncated test DB) reads as
 * NOT paused. Read by the chat handler on getAppDb() (no tenant GUC).
 */
export async function isPlatformPaused(): Promise<boolean> {
  const res = await getAppDb().execute<{ value: unknown }>(
    sql`select value from platform_flags where key = ${PLATFORM_PAUSED_KEY}`,
  );
  return res.rows[0]?.value === true;
}

/**
 * Flip the §17.3 global pause. Upserts platform_flags.platform_paused. Callers
 * (the platform console) are responsible for gating on isPlatformAdmin first.
 */
export async function setPlatformPaused(paused: boolean): Promise<void> {
  await getAppDb().execute(sql`
    insert into platform_flags (key, value, updated_at)
    values (${PLATFORM_PAUSED_KEY}, to_jsonb(${paused}::boolean), now())
    on conflict (key) do update set value = excluded.value, updated_at = now()
  `);
}

/**
 * §15.4 platform authorization gate: is this better-auth user id a platform
 * admin? Checked before granting access to /platform (the god-mode surface),
 * before any tenant context exists. Returns false for malformed input.
 */
export async function isPlatformAdmin(userId: string): Promise<boolean> {
  const parsed = userIdSchema.safeParse(userId);
  if (!parsed.success) return false;
  const res = await getAppDb().execute<{ present: boolean }>(
    sql`select exists(select 1 from platform_admins where user_id = ${parsed.data}) as present`,
  );
  return res.rows[0]?.present === true;
}

/** Close every pool this process opened (tests, CLI scripts, shutdown hooks). */
export async function closePools(): Promise<void> {
  const open = [...handles.values()];
  handles.clear();
  await Promise.all(open.map((h) => h.pool.end()));
}
