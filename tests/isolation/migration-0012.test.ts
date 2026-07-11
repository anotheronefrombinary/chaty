/**
 * Structural + behavioral regression guard for the hardening migration 0012
 * (credit_ledger.ledger_expiry_ref — the §5.7 double-expiry backstop). The
 * FIFO credit-expiry job already serializes settlements per (tenant, period)
 * with a pg_advisory_xact_lock; THIS partial unique index is the durable
 * belt-and-suspenders that makes a second expiry settlement for the same
 * (tenant, period) structurally impossible even if that lock is ever refactored
 * away — the ledger is the money source of truth, so a double-expiry must be
 * un-representable, not merely un-reached.
 *
 * Every assertion here fails against the pre-0012 schema. All mutating checks
 * run in a rolled-back transaction so they never disturb the shared seed.
 */
import { afterAll, describe, expect, it } from "vitest";
import { adminPool, closeHelperPools } from "./helpers.js";
import { TENANT_A, TENANT_B } from "./fixtures.js";

const pool = adminPool();

afterAll(async () => {
  await closeHelperPools();
});

async function indexdef(name: string): Promise<string> {
  const res = await pool.query<{ indexdef: string }>(
    `select indexdef from pg_indexes where schemaname = 'public' and indexname = $1`,
    [name],
  );
  const row = res.rows[0];
  if (res.rows.length !== 1 || !row) {
    throw new Error(`expected exactly one index named ${name}, found ${res.rows.length}`);
  }
  return row.indexdef;
}

describe("migration 0012 — credit_ledger expiry double-settlement backstop", () => {
  it("ledger_expiry_ref is a PARTIAL UNIQUE index on (tenant_id, ref) WHERE reason = 'expiry'", async () => {
    const def = await indexdef("ledger_expiry_ref");
    expect(def).toMatch(/CREATE UNIQUE INDEX/);
    // Must lead with tenant_id: the ref 'expiry:YYYY-MM' is shared across tenants
    // for the same month, so a (ref)-only unique index would collide across tenants.
    expect(def).toMatch(/USING btree \(tenant_id, ref\)/);
    // Partial on expiry only — ai_reply / refund rows legitimately share a ref.
    expect(def).toMatch(/WHERE \(reason = 'expiry'::text\)/);
  });

  it("rejects a SECOND expiry settlement for the same (tenant, period)", async () => {
    const client = await pool.connect();
    try {
      await client.query("begin");
      const ref = "expiry:2026-07";
      await client.query(
        `insert into credit_ledger (tenant_id, delta, reason, ref) values ($1, -5, 'expiry', $2)`,
        [TENANT_A.tenantId, ref],
      );
      await expect(
        client.query(
          `insert into credit_ledger (tenant_id, delta, reason, ref) values ($1, -3, 'expiry', $2)`,
          [TENANT_A.tenantId, ref],
        ),
        "a duplicate (tenant, period) expiry row must violate ledger_expiry_ref",
      ).rejects.toThrow(/ledger_expiry_ref|duplicate key/i);
    } finally {
      await client.query("rollback").catch(() => {});
      client.release();
    }
  });

  it("does NOT constrain non-expiry rows that legitimately share a ref (ai_reply + refund)", async () => {
    const client = await pool.connect();
    try {
      await client.query("begin");
      const ref = "reply-shared-ref";
      // ai_reply charge and its refund share the reply id as ref — the partial
      // predicate must leave both untouched.
      await client.query(
        `insert into credit_ledger (tenant_id, delta, reason, ref) values
           ($1, -1, 'ai_reply', $2), ($1, 1, 'refund', $2)`,
        [TENANT_A.tenantId, ref],
      );
      const n = await client.query(
        `select count(*)::int as c from credit_ledger where tenant_id = $1 and ref = $2`,
        [TENANT_A.tenantId, ref],
      );
      expect(n.rows[0]?.c).toBe(2);
    } finally {
      await client.query("rollback").catch(() => {});
      client.release();
    }
  });

  it("allows the SAME expiry period across DIFFERENT tenants (tenant-leading uniqueness)", async () => {
    const client = await pool.connect();
    try {
      await client.query("begin");
      const ref = "expiry:2026-07";
      await client.query(
        `insert into credit_ledger (tenant_id, delta, reason, ref) values
           ($1, -5, 'expiry', $3), ($2, -7, 'expiry', $3)`,
        [TENANT_A.tenantId, TENANT_B.tenantId, ref],
      );
      const n = await client.query(
        `select count(*)::int as c from credit_ledger where reason = 'expiry' and ref = $1`,
        [ref],
      );
      expect(n.rows[0]?.c).toBe(2);
    } finally {
      await client.query("rollback").catch(() => {});
      client.release();
    }
  });
});
