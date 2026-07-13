/**
 * v1.2 multi-workspace — DB-level guarantees:
 *  1. One user can hold memberships in several tenants (unique index gone).
 *  2. resolveMembershipForUser: own tenant → membership; foreign/unknown/
 *     malformed tenant id → null (indistinguishable, fail-closed).
 *  3. resolveTenantsForUser: exactly the caller's verified memberships,
 *     createdAt-ascending; resolveTenantForUser === first of that list.
 *  4. createTenantForUser maxWorkspaces cap is race-proof: two CONCURRENT
 *     calls with maxWorkspaces:1 for a fresh user yield exactly one tenant
 *     (advisory lock serializes; loser gets WorkspaceLimitError). This is the
 *     replacement for the dropped unique-index backstop.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closePools } from "@chaty/db";
import {
  createTenantForUser,
  resolveMembershipForUser,
  resolveTenantForUser,
  resolveTenantsForUser,
  WorkspaceLimitError,
} from "@chaty/core/tenants";
import { adminPool, closeHelperPools } from "./helpers.js";
import { TENANT_A } from "./fixtures.js";

const USER_MULTI = "iso-user-multi-workspace";
const USER_RACE = "iso-user-provision-race";

beforeAll(async () => {
  for (const [id, email] of [
    [USER_MULTI, "multi-ws@iso.test"],
    [USER_RACE, "race-ws@iso.test"],
  ] as const) {
    await adminPool().query(
      `insert into "user" (id, name, email, email_verified)
       values ($1, $1, $2, true)
       on conflict (id) do nothing`,
      [id, email],
    );
  }
});

afterAll(async () => {
  await closePools();
  await closeHelperPools();
});

describe("multi-membership resolution", () => {
  it("one user can own two workspaces; resolveTenantsForUser returns both, createdAt-ascending", async () => {
    const first = await createTenantForUser(USER_MULTI, {
      name: "Multi Shop One",
      currency: "USD",
    });
    const second = await createTenantForUser(USER_MULTI, {
      name: "Multi Shop Two",
      currency: "GEL",
    });
    expect(second.id).not.toBe(first.id);

    const memberships = await resolveTenantsForUser(USER_MULTI);
    // Order-independent membership check first (createdAt can tie at ms
    // precision), then a determinism check: the ordering is a total order
    // (createdAt, then tenant id), so a second resolve returns the SAME order.
    const ids = memberships.map((m) => m.tenant.id);
    expect([...ids].sort()).toEqual([first.id, second.id].sort());
    expect(memberships.every((m) => m.role === "owner")).toBe(true);
    const again = await resolveTenantsForUser(USER_MULTI);
    expect(again.map((m) => m.tenant.id)).toEqual(ids);
  });

  it("resolveTenantForUser returns the first-created workspace (stable default)", async () => {
    const memberships = await resolveTenantsForUser(USER_MULTI);
    const single = await resolveTenantForUser(USER_MULTI);
    expect(single?.tenant.id).toBe(memberships[0]!.tenant.id);
  });

  it("resolveMembershipForUser: own tenant → membership; foreign, unknown, and malformed ids → null", async () => {
    const memberships = await resolveTenantsForUser(USER_MULTI);
    const own = await resolveMembershipForUser(USER_MULTI, memberships[0]!.tenant.id);
    expect(own?.role).toBe("owner");
    expect(own?.tenant.id).toBe(memberships[0]!.tenant.id);

    // TENANT_A.tenantId: a REAL, existing tenant USER_MULTI is NOT a member
    // of — the null must come from the RLS membership check, not the uuid
    // guard (SeededTenant is an object; its id string is .tenantId).
    expect(
      await resolveMembershipForUser(USER_MULTI, TENANT_A.tenantId),
    ).toBeNull();
    expect(
      await resolveMembershipForUser(USER_MULTI, crypto.randomUUID()),
    ).toBeNull();
    expect(await resolveMembershipForUser(USER_MULTI, "not-a-uuid")).toBeNull();
  });
});

describe("maxWorkspaces cap (the race backstop)", () => {
  it("two CONCURRENT maxWorkspaces:1 provisions for a fresh user → exactly one tenant + one WorkspaceLimitError", async () => {
    const results = await Promise.allSettled([
      createTenantForUser(
        USER_RACE,
        { name: "Race Shop A", currency: "USD" },
        { maxWorkspaces: 1 },
      ),
      createTenantForUser(
        USER_RACE,
        { name: "Race Shop B", currency: "USD" },
        { maxWorkspaces: 1 },
      ),
    ]);
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(
      WorkspaceLimitError,
    );

    const memberships = await resolveTenantsForUser(USER_RACE);
    expect(memberships).toHaveLength(1);
  });

  it("sequential provision under the cap succeeds; at the cap throws WorkspaceLimitError with the limit", async () => {
    // USER_RACE has exactly 1 workspace from the race test above.
    const second = await createTenantForUser(
      USER_RACE,
      { name: "Race Shop C", currency: "EUR" },
      { maxWorkspaces: 2 },
    );
    expect(second.id).toBeTruthy();

    await expect(
      createTenantForUser(
        USER_RACE,
        { name: "Race Shop D", currency: "EUR" },
        { maxWorkspaces: 2 },
      ),
    ).rejects.toMatchObject({ name: "WorkspaceLimitError", limit: 2 });
  });
});
