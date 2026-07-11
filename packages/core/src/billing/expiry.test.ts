/**
 * §5.7 12-month FIFO credit expiry — pure reconstruction + the DB-backed
 * per-tenant settlement (correct rows + idempotency). Throwaway tenant.
 */
import { closePools, creditLedger, getAppDb, tenants, withTenant } from "@chaty/db";
import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { drizzleOperators } from "../products/operators";
import {
  computeFifoExpiry,
  expireCreditsForTenant,
  expiryPeriod,
  monthsBefore,
  type FifoLedgerRow,
} from "./expiry";

const db = getAppDb();
const createdTenantIds: string[] = [];

afterAll(async () => {
  if (createdTenantIds.length > 0) {
    const { inArray } = drizzleOperators();
    await db.delete(tenants).where(inArray(tenants.id, createdTenantIds));
  }
  await closePools();
});

async function makeTenant(balance: number): Promise<string> {
  const suffix = randomUUID();
  const [t] = await db
    .insert(tenants)
    .values({
      name: "Expiry Test",
      slug: `bill-expiry-${suffix}`,
      publicKey: `pk_test_expiry_${suffix}`,
      creditBalance: balance,
      settings: { currency: "usd" },
    })
    .returning({ id: tenants.id });
  createdTenantIds.push(t!.id);
  return t!.id;
}

const D = (iso: string) => new Date(iso);

describe("computeFifoExpiry (pure)", () => {
  it("expires only the un-consumed remainder of over-aged lots, FIFO", () => {
    // cutoff = the 12-months-ago boundary; lots older than it expire.
    const cutoff = D("2026-07-15T00:00:00Z");
    const rows: FifoLedgerRow[] = [
      { id: 1, delta: 100, createdAt: D("2026-01-01T00:00:00Z") }, // old lot (< cutoff)
      { id: 2, delta: -30, createdAt: D("2026-02-01T00:00:00Z") }, // consumes oldest → 70 left
      { id: 3, delta: 50, createdAt: D("2027-06-01T00:00:00Z") }, // recent lot (>= cutoff)
    ];
    const { expiring, ledgerBalance } = computeFifoExpiry(rows, cutoff);
    expect(expiring).toBe(70);
    expect(ledgerBalance).toBe(120);
  });

  it("prior expiry rows (negative deltas) consume the already-expired lots", () => {
    const cutoff = D("2026-08-15T00:00:00Z");
    const rows: FifoLedgerRow[] = [
      { id: 1, delta: 100, createdAt: D("2026-01-01T00:00:00Z") },
      { id: 2, delta: -30, createdAt: D("2026-02-01T00:00:00Z") },
      { id: 3, delta: -70, createdAt: D("2026-07-15T00:00:00Z") }, // last month's expiry row
      { id: 4, delta: 50, createdAt: D("2027-06-01T00:00:00Z") },
    ];
    // The old lot is fully consumed (30 + 70); the recent 50 is within window.
    expect(computeFifoExpiry(rows, cutoff).expiring).toBe(0);
  });

  it("nothing expires when every lot is inside the window", () => {
    const cutoff = D("2026-01-01T00:00:00Z");
    const rows: FifoLedgerRow[] = [{ id: 1, delta: 100, createdAt: D("2026-06-01T00:00:00Z") }];
    expect(computeFifoExpiry(rows, cutoff).expiring).toBe(0);
  });
});

describe("expiryPeriod / monthsBefore", () => {
  it("period is UTC YYYY-MM and monthsBefore rolls the year back", () => {
    expect(expiryPeriod(D("2027-07-15T12:00:00Z"))).toBe("2027-07");
    expect(monthsBefore(D("2027-07-15T00:00:00Z"), 12).toISOString().slice(0, 10)).toBe("2026-07-15");
  });
});

describe("expireCreditsForTenant (DB, correct rows + idempotent)", () => {
  it("writes one expiry row for the over-aged remainder and decrements the balance", async () => {
    const now = D("2027-07-15T00:00:00Z");
    const tenantId = await makeTenant(120); // matches the ledger sum below
    await withTenant(tenantId, async (tx) => {
      await tx.insert(creditLedger).values([
        { tenantId, delta: 100, reason: "purchase", ref: `cs_${randomUUID()}`, createdAt: D("2026-01-01T00:00:00Z") },
        { tenantId, delta: -30, reason: "ai_reply", ref: randomUUID(), createdAt: D("2026-02-01T00:00:00Z") },
        { tenantId, delta: 50, reason: "purchase", ref: `cs_${randomUUID()}`, createdAt: D("2027-06-01T00:00:00Z") },
      ]);
    });

    const first = await expireCreditsForTenant(tenantId, { now });
    expect(first.expired).toBe(true);
    expect(first.credits).toBe(70);
    expect(first.period).toBe("2027-07");
    expect(first.balance).toBe(50);

    // The expiry ledger row exists with the period ref and the negative delta.
    const { sql } = drizzleOperators();
    const rows = await withTenant(tenantId, (tx) =>
      tx.execute(sql`
        select delta, ref from credit_ledger
         where tenant_id = ${tenantId} and reason = 'expiry'`),
    );
    expect(rows.rows).toHaveLength(1);
    expect(Number((rows.rows[0] as { delta: number | string }).delta)).toBe(-70);
    expect((rows.rows[0] as { ref: string }).ref).toBe("expiry:2027-07");

    // Idempotent: a second run in the same period is a clean no-op.
    const second = await expireCreditsForTenant(tenantId, { now });
    expect(second.expired).toBe(false);
    expect(second.reason).toBe("already_expired");
    expect(second.balance).toBe(50);

    const after = await withTenant(tenantId, (tx) =>
      tx.execute(sql`select count(*)::int as n from credit_ledger where tenant_id = ${tenantId} and reason = 'expiry'`),
    );
    expect(Number((after.rows[0] as { n: number }).n)).toBe(1);
  });

  it("no-ops (nothing_to_expire) when all credits are within the window", async () => {
    const now = D("2027-07-15T00:00:00Z");
    const tenantId = await makeTenant(200);
    await withTenant(tenantId, async (tx) => {
      await tx
        .insert(creditLedger)
        .values({ tenantId, delta: 200, reason: "purchase", ref: `cs_${randomUUID()}`, createdAt: D("2027-06-01T00:00:00Z") });
    });
    const result = await expireCreditsForTenant(tenantId, { now });
    expect(result.expired).toBe(false);
    expect(result.reason).toBe("nothing_to_expire");
    expect(result.balance).toBe(200);
  });

  it("concurrent runs (manual racing the cron) expire exactly once — no double-expiry", async () => {
    // Regression (§5.7): without the per-(tenant, period) advisory lock, two
    // settlements for the same period both pass the idempotency SELECT (neither
    // has committed yet), both insert an expiry row and both decrement — a double
    // expiry. The lock serializes them so exactly one settles.
    const now = D("2027-07-15T00:00:00Z");
    const tenantId = await makeTenant(120);
    await withTenant(tenantId, async (tx) => {
      await tx.insert(creditLedger).values([
        { tenantId, delta: 100, reason: "purchase", ref: `cs_${randomUUID()}`, createdAt: D("2026-01-01T00:00:00Z") },
        { tenantId, delta: -30, reason: "ai_reply", ref: randomUUID(), createdAt: D("2026-02-01T00:00:00Z") },
        { tenantId, delta: 50, reason: "purchase", ref: `cs_${randomUUID()}`, createdAt: D("2027-06-01T00:00:00Z") },
      ]);
    });

    // Fire several settlements at once — enough overlap that the pre-fix race
    // would have been provoked; the lock keeps the outcome deterministic.
    const results = await Promise.all(
      Array.from({ length: 6 }, () => expireCreditsForTenant(tenantId, { now })),
    );

    // Exactly one run actually expired; the rest saw the committed row → no-op.
    expect(results.filter((r) => r.expired)).toHaveLength(1);
    const settled = results.find((r) => r.expired)!;
    expect(settled.credits).toBe(70);
    expect(results.every((r) => r.balance === 50)).toBe(true);

    // The ledger holds exactly ONE expiry row and the cache decremented once.
    const { sql } = drizzleOperators();
    const rows = await withTenant(tenantId, (tx) =>
      tx.execute(sql`select count(*)::int as n from credit_ledger where tenant_id = ${tenantId} and reason = 'expiry'`),
    );
    expect(Number((rows.rows[0] as { n: number }).n)).toBe(1);
    const bal = await withTenant(tenantId, (tx) =>
      tx.execute(sql`select credit_balance from tenants where id = ${tenantId}`),
    );
    expect(Number((bal.rows[0] as { credit_balance: number | string }).credit_balance)).toBe(50);
  });
});
