/**
 * Data-driven RLS matrix — SPEC §3 items 1–2, week-1 definition of done.
 *
 * Tables are discovered dynamically from information_schema (every base table
 * in schema public carrying tenant_id) — NOT from the fixture map — so a new
 * tenant-owned table added without a fixture fails the suite instead of being
 * silently skipped.
 *
 * Per table, as the RLS-bound chaty_app role:
 *   1. withTenant(A) (the real @chaty/db path) sees only A rows, and >0 rows.
 *   2. No GUC → the statement ERRORS (asserted consistently: the policy's
 *      current_setting('app.tenant_id') has no missing_ok, so an unset GUC
 *      raises 42704 on a fresh session — and a reset-to-'' GUC raises 22P02.
 *      Rows are never returned; the failure mode is fail-closed.)
 *   3. withTenant(A) SELECT of a B row by primary key → 0 rows.
 *   4. INSERT carrying B's tenant_id under GUC A → rejected by the policy's
 *      WITH CHECK (SQLSTATE 42501).
 *   5. UPDATE of a B row under GUC A → 0 rows affected.
 *
 * Fixture rows (one per table per tenant) are inserted by chaty_admin
 * (superuser, bypasses RLS) in each table's beforeAll; the cross-tenant
 * probes themselves all run as chaty_app.
 */
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  APP_TEST_URL,
  adminPool,
  appPool,
  closeHelperPools,
  discoverTenantTables,
  errorChainText,
  pgErrorCode,
  quoteIdent,
  withGuc,
} from "./helpers.js";
import { TABLE_FIXTURES, TENANT_A, TENANT_B, type TableFixture } from "./fixtures.js";
import { closePools, withTenant } from "@chaty/db";

const tenantTables = await discoverTenantTables(adminPool());

/** Fresh, GUC-less chaty_app session for the no-GUC probes (fail-closed check). */
let freshAppClient: pg.Client;

beforeAll(async () => {
  freshAppClient = new pg.Client({ connectionString: APP_TEST_URL });
  await freshAppClient.connect();
});

afterAll(async () => {
  await freshAppClient.end();
  await closePools(); // @chaty/db app pool (withTenant)
  await closeHelperPools();
});

interface InsertedPk {
  [column: string]: unknown;
}

async function insertFixtureAsAdmin(
  table: string,
  fixture: TableFixture,
  row: Record<string, unknown>,
): Promise<InsertedPk> {
  const cols = Object.keys(row);
  const placeholders = cols.map((_, i) => `$${i + 1}`);
  const text = `insert into ${quoteIdent(table)} (${cols.map(quoteIdent).join(", ")})
                values (${placeholders.join(", ")})
                returning ${fixture.pk.map(quoteIdent).join(", ")}`;
  const res = await adminPool().query(text, cols.map((c) => row[c]));
  const pk = res.rows[0] as InsertedPk | undefined;
  if (!pk) throw new Error(`fixture insert for ${table} returned no primary key`);
  return pk;
}

function pkPredicate(pk: string[], startAt: number): string {
  return pk.map((col, i) => `${quoteIdent(col)} = $${startAt + i}`).join(" and ");
}

it("every discovered tenant_id table has a fixture (and no fixture is stale)", () => {
  const missing = tenantTables.filter((t) => !(t in TABLE_FIXTURES));
  const stale = Object.keys(TABLE_FIXTURES).filter((t) => !tenantTables.includes(t));
  expect(
    missing,
    `tenant-owned table(s) without a fixture in tests/isolation/fixtures.ts — add one so the RLS matrix covers them: ${missing.join(", ")}`,
  ).toEqual([]);
  expect(
    stale,
    `fixtures for table(s) that no longer exist — remove them: ${stale.join(", ")}`,
  ).toEqual([]);
});

it("discovers a sane number of tenant-owned tables", () => {
  // 26 post-hardening (§16.6 faq_drafts + the reply_traces grounding-trace
  // store); 24 post-punch-list (§14.7 tenant_daily); 20 at phase 2, 12 post-v1.
  // This floor stops an empty/wrong database from vacuously passing the matrix.
  expect(tenantTables.length).toBeGreaterThanOrEqual(18);
});

for (const table of tenantTables) {
  const fixture = TABLE_FIXTURES[table];
  if (!fixture) continue; // already failed loudly in the coverage test above

  describe(`rls: ${table}`, () => {
    let pkB: InsertedPk;

    beforeAll(async () => {
      // One minimal valid row per tenant, inserted by the superuser so the
      // probes below always have both an own-tenant and a foreign-tenant row.
      await insertFixtureAsAdmin(table, fixture, fixture.row(TENANT_A));
      pkB = await insertFixtureAsAdmin(table, fixture, fixture.row(TENANT_B));
    });

    it("withTenant(A) sees only tenant A rows", async () => {
      const result = await withTenant(TENANT_A.tenantId, (tx) =>
        tx.execute(`select tenant_id::text as tenant_id from ${quoteIdent(table)}`),
      );
      const rows = result.rows as Array<{ tenant_id: string }>;
      expect(rows.length, `expected at least the seeded/fixture rows of tenant A in ${table}`).toBeGreaterThan(0);
      const foreign = rows.filter((r) => r.tenant_id !== TENANT_A.tenantId);
      expect(foreign, `tenant B rows leaked through withTenant(A) on ${table}`).toEqual([]);
    });

    it("no GUC → statement errors (fail-closed, never returns rows)", async () => {
      if (table === "tenant_members") {
        // PINNED POLICY DIFFERENCE: tenant_members' tenant_isolation policy is
        // null-safe (missing_ok + nullif) so the app.user_id membership
        // discovery (withUser) can evaluate it without app.tenant_id set —
        // permissive policies OR together, so an erroring branch would break
        // the discovery SELECT. Fail-closed here means ZERO ROWS, not an
        // error: with neither GUC set, both policy branches read NULL and no
        // row is ever visible. (membership.test.ts covers the user-GUC side.)
        const res = await freshAppClient.query(
          `select tenant_id from ${quoteIdent(table)}`,
        );
        expect(
          res.rows,
          "GUC-less select on tenant_members must return zero rows",
        ).toEqual([]);
        return;
      }
      let caught: unknown;
      try {
        await freshAppClient.query(`select tenant_id from ${quoteIdent(table)}`);
      } catch (err) {
        caught = err;
      }
      expect(caught, `GUC-less select on ${table} must raise, not return rows`).toBeDefined();
      // 42704: unrecognized configuration parameter (GUC never set on session)
      // 22P02: invalid uuid cast (GUC reset to '' after a prior transaction)
      expect(["42704", "22P02"]).toContain(pgErrorCode(caught));
    });

    it("withTenant(A) cannot select tenant B's row by primary key", async () => {
      const values = fixture.pk.map((col) => pkB[col]);
      const rowCount = await withGuc(appPool(), TENANT_A.tenantId, async (client) => {
        const res = await client.query(
          `select 1 from ${quoteIdent(table)} where ${pkPredicate(fixture.pk, 1)}`,
          values,
        );
        return res.rowCount ?? 0;
      });
      expect(rowCount, `tenant B's ${table} row is visible under GUC A`).toBe(0);

      // Sanity: the same primary key IS visible under B's own GUC — proves
      // the empty result above is isolation, not a bad predicate.
      const ownCount = await withGuc(appPool(), TENANT_B.tenantId, async (client) => {
        const res = await client.query(
          `select 1 from ${quoteIdent(table)} where ${pkPredicate(fixture.pk, 1)}`,
          values,
        );
        return res.rowCount ?? 0;
      });
      expect(ownCount).toBe(1);
    });

    it("INSERT carrying B's tenant_id under GUC A is rejected by WITH CHECK", async () => {
      const row = fixture.row(TENANT_B); // fresh values, B's tenant_id
      const cols = Object.keys(row);
      const placeholders = cols.map((_, i) => `$${i + 1}`);
      let caught: unknown;
      try {
        await withGuc(appPool(), TENANT_A.tenantId, async (client) => {
          await client.query(
            `insert into ${quoteIdent(table)} (${cols.map(quoteIdent).join(", ")})
             values (${placeholders.join(", ")})`,
            cols.map((c) => row[c]),
          );
        });
      } catch (err) {
        caught = err;
      }
      expect(caught, `cross-tenant INSERT into ${table} was not rejected`).toBeDefined();
      expect(pgErrorCode(caught), errorChainText(caught)).toBe("42501");
      expect(errorChainText(caught)).toMatch(/row-level security/i);
    });

    it("UPDATE of a B row under GUC A affects 0 rows", async () => {
      const values = fixture.pk.map((col) => pkB[col]);
      const rowCount = await withGuc(appPool(), TENANT_A.tenantId, async (client) => {
        const res = await client.query(
          `update ${quoteIdent(table)} set tenant_id = tenant_id
            where ${pkPredicate(fixture.pk, 1)}`,
          values,
        );
        return res.rowCount ?? 0;
      });
      expect(rowCount, `UPDATE under GUC A reached tenant B's ${table} row`).toBe(0);

      // Sanity: under B's own GUC the same UPDATE matches exactly 1 row
      // (withGuc rolls back, so nothing persists).
      const ownCount = await withGuc(appPool(), TENANT_B.tenantId, async (client) => {
        const res = await client.query(
          `update ${quoteIdent(table)} set tenant_id = tenant_id
            where ${pkPredicate(fixture.pk, 1)}`,
          values,
        );
        return res.rowCount ?? 0;
      });
      expect(ownCount).toBe(1);
    });
  });
}
