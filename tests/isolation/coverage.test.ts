/**
 * THE GUARD — SPEC §3: "no table ships without them".
 *
 * Structural assertions against pg catalogs (not against our own schema.ts,
 * which could share a blind spot):
 *
 *   - Every base table in schema public with a tenant_id column has
 *     rowsecurity = true AND forcerowsecurity = true AND at least one policy
 *     whose USING references app.tenant_id and whose write path (WITH CHECK,
 *     or USING when WITH CHECK is omitted — Postgres falls back) references
 *     app.tenant_id.
 *   - Every public base table WITHOUT tenant_id must be on the explicit
 *     allowlist below. A new table that is neither tenant-owned nor
 *     allowlisted fails this suite — that is the point.
 *   - Only known schemas exist (public + drizzle migrations meta + pgboss).
 *   - chaty_app has NOBYPASSRLS (and is not superuser); chaty_ops has
 *     BYPASSRLS.
 */
import { afterAll, describe, expect, it } from "vitest";
import { adminPool, closeHelperPools, discoverTenantTables } from "./helpers.js";

/**
 * Public tables that legitimately carry NO tenant_id:
 *  - tenants: the tenant root itself (resolved by public_key/slug pre-GUC).
 *  - user/session/account/verification: better-auth platform-global tables;
 *    membership is tenant-scoped via tenant_members instead.
 *  - webhook_events: platform-global provider-event log (SPEC §3/§14.5 —
 *    "platform-global tables like webhook_events excepted"). The tenant is
 *    resolved from the verified payload AFTER the fact, so the row carries no
 *    tenant_id and no RLS; idempotency is the (provider, event_id) primary key.
 *  - rate_counters: §14.1 durable rate-limiter counters (UNLOGGED). Keyed by an
 *    opaque bucket string, written by the app pool with no tenant GUC —
 *    platform infra, no tenant_id, no RLS.
 *  - platform_flags: §17.3 platform-global config incl. the platform-wide kill
 *    switch (platform_paused). Single source of truth for the whole platform,
 *    not any one tenant — no tenant_id, no RLS.
 *  - platform_admins: §15.4 owner-console identity — the allowlist of users who
 *    may reach /platform. Platform-global authz, checked pre-tenant — no
 *    tenant_id, no RLS.
 * NOTE: admin_impersonations (§14.5) is deliberately NOT here — it carries
 * tenant_id and keeps full ENABLE+FORCE RLS like every other tenant table (the
 * platform console writes it under withTenant(impersonatedTenantId) and reads
 * the global audit via dangerouslyCrossTenantDb). Keeping the "every tenant_id
 * table is RLS-isolated" invariant universal is the whole point of this guard.
 * Drizzle migrations meta lives in schema "drizzle" and pg-boss in schema
 * "pgboss" — both outside public, covered by the known-schemas test below.
 */
const NON_TENANT_ALLOWLIST = [
  "account",
  "platform_admins",
  "platform_flags",
  "rate_counters",
  "session",
  "tenants",
  "user",
  "verification",
  "webhook_events",
];

const pool = adminPool();

afterAll(async () => {
  await closeHelperPools();
});

interface TableSecurity {
  relname: string;
  relrowsecurity: boolean;
  relforcerowsecurity: boolean;
}

interface PolicyRow {
  tablename: string;
  cmd: string;
  qual: string | null;
  with_check: string | null;
}

const tenantTables = await discoverTenantTables(pool);

const allPublicTables = (
  await pool.query<{ table_name: string }>(
    `select table_name from information_schema.tables
      where table_schema = 'public' and table_type = 'BASE TABLE'
      order by table_name`,
  )
).rows.map((r) => r.table_name);

const security = (
  await pool.query<TableSecurity>(
    `select c.relname, c.relrowsecurity, c.relforcerowsecurity
       from pg_class c
       join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind = 'r'`,
  )
).rows;

const policies = (
  await pool.query<PolicyRow>(
    `select tablename, cmd, qual, with_check
       from pg_policies
      where schemaname = 'public'`,
  )
).rows;

describe("RLS coverage guard", () => {
  it("finds the schema (sanity floor)", () => {
    // Floors stop an empty/wrong database from vacuously passing the matrix.
    // Post-hardening: 35 public base tables, 26 carrying tenant_id — the two most
    // recent tenant tables are §16.6's faq_drafts (flywheel auto-draft queue) and
    // the observability grounding-trace store reply_traces. Post-punch-list was
    // 34 / 25 (§14.7 tenant_daily + faq_drafts); phase 4 32 / 23 (plan_events);
    // phase 3 31 / 22 (channel_connections + catalog_connections); phase 2 29 / 20.
    expect(allPublicTables.length).toBeGreaterThanOrEqual(24);
    expect(tenantTables.length).toBeGreaterThanOrEqual(18);
  });

  it("every tenant_id table has ENABLE ROW LEVEL SECURITY", () => {
    const missing = tenantTables.filter(
      (t) => !security.some((s) => s.relname === t && s.relrowsecurity),
    );
    expect(
      missing,
      `tables missing ENABLE ROW LEVEL SECURITY: ${missing.join(", ")}`,
    ).toEqual([]);
  });

  it("every tenant_id table has FORCE ROW LEVEL SECURITY (binds the owner too)", () => {
    const missing = tenantTables.filter(
      (t) => !security.some((s) => s.relname === t && s.relforcerowsecurity),
    );
    expect(
      missing,
      `tables missing FORCE ROW LEVEL SECURITY (see drizzle/0001_rls-force.sql): ${missing.join(", ")}`,
    ).toEqual([]);
  });

  it("every tenant_id table has a policy keying reads AND writes on app.tenant_id", () => {
    const violations: string[] = [];
    for (const table of tenantTables) {
      const own = policies.filter((p) => p.tablename === table);
      const readsGuarded = own.some((p) => (p.qual ?? "").includes("app.tenant_id"));
      const writesGuarded = own.some((p) =>
        p.with_check !== null
          ? p.with_check.includes("app.tenant_id")
          : (p.qual ?? "").includes("app.tenant_id"), // WITH CHECK falls back to USING
      );
      if (own.length === 0) violations.push(`${table}: no policies at all`);
      else if (!readsGuarded) violations.push(`${table}: no policy USING app.tenant_id`);
      else if (!writesGuarded) violations.push(`${table}: no policy WITH CHECK on app.tenant_id`);
    }
    expect(violations, violations.join("; ")).toEqual([]);
  });

  it("every public table without tenant_id is explicitly allowlisted", () => {
    const nonTenant = allPublicTables.filter((t) => !tenantTables.includes(t));
    const unlisted = nonTenant.filter((t) => !NON_TENANT_ALLOWLIST.includes(t));
    expect(
      unlisted,
      `new table(s) with neither tenant_id nor an allowlist entry — every table must be tenant-owned (tenant_id + RLS + fixture) or deliberately platform-global (add to NON_TENANT_ALLOWLIST with a justification): ${unlisted.join(", ")}`,
    ).toEqual([]);
  });

  it("the allowlist stays honest (entries exist and really lack tenant_id)", () => {
    const gone = NON_TENANT_ALLOWLIST.filter((t) => !allPublicTables.includes(t));
    const nowTenantOwned = NON_TENANT_ALLOWLIST.filter((t) => tenantTables.includes(t));
    expect(gone, `allowlist entries for dropped tables — remove: ${gone.join(", ")}`).toEqual([]);
    expect(
      nowTenantOwned,
      `allowlisted tables that now carry tenant_id — remove from allowlist: ${nowTenantOwned.join(", ")}`,
    ).toEqual([]);
  });

  it("only known schemas exist (public, drizzle meta, pgboss)", async () => {
    const res = await pool.query<{ nspname: string }>(
      `select nspname from pg_namespace
        where nspname not in ('pg_catalog', 'information_schema', 'pg_toast')
          and nspname not like 'pg_temp%' and nspname not like 'pg_toast_temp%'`,
    );
    const unknown = res.rows
      .map((r) => r.nspname)
      .filter((n) => !["public", "drizzle", "pgboss"].includes(n));
    expect(
      unknown,
      `unexpected schema(s) — extend the isolation suite before shipping tables there: ${unknown.join(", ")}`,
    ).toEqual([]);
  });

  it("chaty_app is NOBYPASSRLS and not superuser; chaty_ops is BYPASSRLS", async () => {
    const res = await pool.query<{ rolname: string; rolbypassrls: boolean; rolsuper: boolean }>(
      `select rolname, rolbypassrls, rolsuper
         from pg_roles where rolname in ('chaty_app', 'chaty_ops')`,
    );
    const app = res.rows.find((r) => r.rolname === "chaty_app");
    const ops = res.rows.find((r) => r.rolname === "chaty_ops");
    expect(app, "role chaty_app does not exist").toBeDefined();
    expect(ops, "role chaty_ops does not exist").toBeDefined();
    expect(app?.rolbypassrls, "chaty_app must NOT bypass RLS").toBe(false);
    expect(app?.rolsuper, "chaty_app must not be superuser").toBe(false);
    expect(ops?.rolbypassrls, "chaty_ops is the designated BYPASSRLS role").toBe(true);
    expect(ops?.rolsuper, "chaty_ops must not be superuser").toBe(false);
  });
});
