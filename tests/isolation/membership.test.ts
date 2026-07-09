/**
 * Membership-discovery policy probes — the app.user_id GUC (auth-hardening
 * backlog, week 2).
 *
 * tenant_members carries a second permissive policy,
 * `tenant_members_self_select` (SELECT-only, USING user_id =
 * current_setting('app.user_id', true)), so the pre-tenant membership lookup
 * runs as the RLS-bound chaty_app role via @chaty/db withUser — the BYPASSRLS
 * ops pool is out of the request path entirely. These tests prove the new
 * policy cannot be abused:
 *
 *   1. Under app.user_id = X (and no tenant GUC), ONLY X's membership rows are
 *      visible — another user's rows read as nonexistent, targeted or not.
 *   2. The policy grants SELECT only: INSERT is rejected by the tenant
 *      policy's WITH CHECK (42501); UPDATE/DELETE reach 0 rows.
 *   3. The user GUC opens no other table: chunks (proxy for every tenant-owned
 *      table with the strict erroring policy) still fails closed.
 *   4. The real paths — withUser and resolveTenantForUser — return exactly the
 *      caller's own membership / verified tenant.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  adminPool,
  appPool,
  closeHelperPools,
  errorChainText,
  pgErrorCode,
  withGuc,
  withUserGuc,
} from "./helpers.js";
import { TENANT_A, TENANT_B } from "./fixtures.js";
import { closePools, withTenant, withUser } from "@chaty/db";
import { resolveTenantForUser } from "@chaty/core/tenants";

/** Membership-less user used for the write probes (created below). */
const PROBE_USER_ID = "iso-user-membership-probe";

beforeAll(async () => {
  await adminPool().query(
    `insert into "user" (id, name, email, email_verified)
     values ($1, 'Membership Probe', 'membership-probe@isolation.test', true)
     on conflict (id) do nothing`,
    [PROBE_USER_ID],
  );
});

afterAll(async () => {
  await closePools();
  await closeHelperPools();
});

describe("tenant_members_self_select (app.user_id GUC)", () => {
  it("user GUC = A's owner sees ONLY their own membership rows", async () => {
    const rows = await withUserGuc(appPool(), TENANT_A.ownerUserId, async (client) => {
      const res = await client.query<{ tenant_id: string; user_id: string }>(
        "select tenant_id::text as tenant_id, user_id from tenant_members",
      );
      return res.rows;
    });
    expect(rows.length, "owner A's own membership must be visible").toBeGreaterThan(0);
    const foreign = rows.filter((r) => r.user_id !== TENANT_A.ownerUserId);
    expect(foreign, "rows of OTHER users leaked through the app.user_id policy").toEqual([]);
    expect(rows.some((r) => r.tenant_id === TENANT_A.tenantId)).toBe(true);
  });

  it("user GUC = A's owner cannot read B's owner row, even targeted by key", async () => {
    const count = await withUserGuc(appPool(), TENANT_A.ownerUserId, async (client) => {
      const res = await client.query(
        "select 1 from tenant_members where user_id = $1",
        [TENANT_B.ownerUserId],
      );
      return res.rowCount ?? 0;
    });
    expect(count, "user A can see user B's membership row").toBe(0);

    // Sanity: the same row IS visible under B's own user GUC — the empty
    // result above is isolation, not a bad predicate.
    const own = await withUserGuc(appPool(), TENANT_B.ownerUserId, async (client) => {
      const res = await client.query(
        "select 1 from tenant_members where user_id = $1",
        [TENANT_B.ownerUserId],
      );
      return res.rowCount ?? 0;
    });
    expect(own).toBe(1);
  });

  it("the policy is SELECT-only: INSERT under a user GUC alone is rejected (42501)", async () => {
    let caught: unknown;
    try {
      await withUserGuc(appPool(), TENANT_A.ownerUserId, async (client) => {
        await client.query(
          "insert into tenant_members (tenant_id, user_id, role) values ($1, $2, 'member')",
          [TENANT_A.tenantId, PROBE_USER_ID],
        );
      });
    } catch (err) {
      caught = err;
    }
    expect(caught, "INSERT under app.user_id alone must be rejected").toBeDefined();
    expect(pgErrorCode(caught), errorChainText(caught)).toBe("42501");
    expect(errorChainText(caught)).toMatch(/row-level security/i);
  });

  it("the policy is SELECT-only: UPDATE/DELETE under a user GUC reach 0 rows", async () => {
    const updated = await withUserGuc(appPool(), TENANT_A.ownerUserId, async (client) => {
      const res = await client.query(
        "update tenant_members set role = 'owner' where user_id = $1",
        [TENANT_A.ownerUserId],
      );
      return res.rowCount ?? 0;
    });
    expect(updated, "UPDATE must not be reachable via the SELECT-only policy").toBe(0);

    const deleted = await withUserGuc(appPool(), TENANT_A.ownerUserId, async (client) => {
      const res = await client.query(
        "delete from tenant_members where user_id = $1",
        [TENANT_A.ownerUserId],
      );
      return res.rowCount ?? 0;
    });
    expect(deleted, "DELETE must not be reachable via the SELECT-only policy").toBe(0);
  });

  it("the user GUC opens NO other tenant-owned table (chunks still fails closed)", async () => {
    let caught: unknown;
    try {
      await withUserGuc(appPool(), TENANT_A.ownerUserId, async (client) => {
        await client.query("select id from chunks");
      });
    } catch (err) {
      caught = err;
    }
    // chunks keeps the strict erroring tenant policy: with app.tenant_id
    // unset ('' on a pooled session or absent on a fresh one) the statement
    // raises — rows never come back under a user GUC.
    expect(caught, "chunks select under app.user_id alone must raise").toBeDefined();
    expect(["42704", "22P02"]).toContain(pgErrorCode(caught));
  });

  it("a tenant GUC alone does not use the user policy: other members stay visible only via tenant_id", async () => {
    // Regression guard for the OR of the two policies under withTenant: GUC A
    // shows ALL of tenant A's membership rows (tenant policy) and nothing of
    // tenant B's, regardless of app.user_id being unset.
    const rows = await withGuc(appPool(), TENANT_A.tenantId, async (client) => {
      const res = await client.query<{ tenant_id: string }>(
        "select tenant_id::text as tenant_id from tenant_members",
      );
      return res.rows;
    });
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.tenant_id === TENANT_A.tenantId)).toBe(true);
  });
});

describe("withUser + resolveTenantForUser (the real request path)", () => {
  it("withUser(A's owner) discovery returns only A's own membership", async () => {
    const rows = await withUser(TENANT_A.ownerUserId, (tx) =>
      tx.query.tenantMembers.findMany({
        columns: { tenantId: true, userId: true },
      }),
    );
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.userId === TENANT_A.ownerUserId)).toBe(true);
  });

  it("withUser rejects an empty userId at the boundary", async () => {
    await expect(withUser("", async () => "never runs")).rejects.toThrow(
      /non-empty string/,
    );
  });

  it("resolveTenantForUser returns each owner's own tenant with role", async () => {
    const a = await resolveTenantForUser(TENANT_A.ownerUserId);
    expect(a?.tenant.id).toBe(TENANT_A.tenantId);
    expect(a?.role).toBe("owner");

    const b = await resolveTenantForUser(TENANT_B.ownerUserId);
    expect(b?.tenant.id).toBe(TENANT_B.tenantId);
    expect(b?.role).toBe("owner");
  });

  it("resolveTenantForUser returns null for a user with no membership", async () => {
    expect(await resolveTenantForUser(PROBE_USER_ID)).toBeNull();
  });

  it("verification step: a candidate that fails withTenant re-check is dropped", async () => {
    // The discovery read is non-authoritative by design; the per-candidate
    // withTenant re-verification is what callers trust. Prove the re-check
    // reads through RLS: under withTenant(A), B's membership is invisible.
    const visible = await withTenant(TENANT_A.tenantId, (tx) =>
      tx.query.tenantMembers.findMany({ columns: { tenantId: true } }),
    );
    expect(visible.every((r) => r.tenantId === TENANT_A.tenantId)).toBe(true);
  });
});
