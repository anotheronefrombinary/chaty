/**
 * Audited-impersonation tests (SPEC §14.5 / §15.4 — SECURITY-CRITICAL).
 *
 * Proves against a live DB: (1) the signed cookie round-trips and rejects
 * tampering; (2) starting an impersonation writes the admin_impersonations audit
 * row; (3) that row is tenant-scoped (invisible under another tenant's RLS GUC);
 * (4) getActiveImpersonation trusts the DB, not the cookie — it goes null once
 * the session is stopped or the acting admin doesn't match; (5) stop is
 * idempotent.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getAppDb, tenants, withTenant } from "@chaty/db";
import { drizzleOperators } from "@chaty/core";
import {
  decodeImpersonationCookie,
  encodeImpersonationCookie,
  getActiveImpersonation,
  startImpersonation,
  stopImpersonation,
  type ImpersonationClaims,
} from "./impersonation";

const createdTenantIds: string[] = [];

async function createTenant(name = "Impersonation Test"): Promise<{ id: string; name: string }> {
  const suffix = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
  const [row] = await getAppDb()
    .insert(tenants)
    .values({
      name: `${name} ${suffix}`,
      slug: `imp-test-${suffix}`,
      publicKey: `pk_test_imp_${suffix}`,
      settings: {},
    })
    .returning({ id: tenants.id, name: tenants.name });
  createdTenantIds.push(row!.id);
  return { id: row!.id, name: row!.name };
}

async function openRowCount(tenantId: string, impersonationId: string): Promise<number> {
  const { sql } = drizzleOperators();
  return withTenant(tenantId, async (tx) => {
    const res = await tx.execute<{ n: number | string }>(sql`
      select count(*)::int as n from admin_impersonations
      where id = ${impersonationId} and tenant_id = ${tenantId} and ended_at is null
    `);
    return Number(res.rows[0]?.n ?? 0);
  });
}

afterAll(async () => {
  const { sql } = drizzleOperators();
  const db = getAppDb();
  for (const id of createdTenantIds) {
    await db.execute(sql`delete from tenants where id = ${id}`); // cascades admin_impersonations
  }
  await import("@chaty/db").then((m) => m.closePools());
});

describe("impersonation cookie signing", () => {
  const claims: ImpersonationClaims = {
    impersonationId: "11111111-1111-4111-8111-111111111111",
    tenantId: "22222222-2222-4222-8222-222222222222",
    adminUserId: "u_admin",
    startedAt: new Date().toISOString(),
  };

  it("round-trips encode → decode", () => {
    const token = encodeImpersonationCookie(claims);
    expect(decodeImpersonationCookie(token)).toEqual(claims);
  });

  it("rejects a tampered payload (signature no longer matches)", () => {
    const token = encodeImpersonationCookie(claims);
    const [payload, sig] = token.split(".");
    // Flip the last char of the payload — signature is now invalid.
    const flipped = `${payload!.slice(0, -1)}${payload!.slice(-1) === "A" ? "B" : "A"}.${sig}`;
    expect(decodeImpersonationCookie(flipped)).toBeNull();
  });

  it("rejects garbage / missing tokens", () => {
    expect(decodeImpersonationCookie(null)).toBeNull();
    expect(decodeImpersonationCookie("")).toBeNull();
    expect(decodeImpersonationCookie("not-a-token")).toBeNull();
    expect(decodeImpersonationCookie("a.b")).toBeNull();
  });
});

describe("start / stop / getActive against the DB", () => {
  const adminId = "u_admin_test";
  let tenantId: string;
  let tenantName: string;
  let otherTenantId: string;

  beforeAll(async () => {
    const t = await createTenant();
    tenantId = t.id;
    tenantName = t.name;
    otherTenantId = (await createTenant("Other")).id;
  });

  it("start writes the audit row (open, tenant-scoped, with reason)", async () => {
    const started = await startImpersonation(adminId, tenantId, "debugging a report");
    expect(started).not.toBeNull();
    expect(started!.tenantId).toBe(tenantId);

    // The row exists and is open under the tenant's own GUC…
    expect(await openRowCount(tenantId, started!.impersonationId)).toBe(1);
    // …and is INVISIBLE under a different tenant's GUC (RLS scoping).
    expect(await openRowCount(otherTenantId, started!.impersonationId)).toBe(0);
  });

  it("getActiveImpersonation trusts the DB row, and stop closes it", async () => {
    const started = await startImpersonation(adminId, tenantId, null);
    const cookie = encodeImpersonationCookie({
      impersonationId: started!.impersonationId,
      tenantId,
      adminUserId: adminId,
      startedAt: started!.startedAt,
    });

    const active = await getActiveImpersonation(adminId, cookie);
    expect(active).not.toBeNull();
    expect(active!.tenantId).toBe(tenantId);
    expect(active!.tenantName).toBe(tenantName);

    // A different session user presenting the same cookie gets nothing.
    expect(await getActiveImpersonation("someone_else", cookie)).toBeNull();

    // Stop closes the row; the very same cookie now resolves to null.
    const stopped = await stopImpersonation(adminId, started!.impersonationId, tenantId);
    expect(stopped).toBe(true);
    expect(await getActiveImpersonation(adminId, cookie)).toBeNull();

    // Idempotent: a second stop updates nothing.
    expect(await stopImpersonation(adminId, started!.impersonationId, tenantId)).toBe(false);
  });

  it("start returns null for an unknown tenant id", async () => {
    const bogus = "99999999-9999-4999-8999-999999999999";
    expect(await startImpersonation(adminId, bogus, null)).toBeNull();
  });
});
