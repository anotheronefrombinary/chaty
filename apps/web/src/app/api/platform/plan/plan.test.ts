/**
 * Platform plan-management tests (SPEC §11.5 / §15.4) against a live DB with
 * throwaway tenants.
 *
 * Proves the four deliverables of the pilot/manual plan path:
 *   1. The privileged set-plan is gated: the guard every /api/platform/plan
 *      handler runs first (resolvePlatformAdmin) DENIES a normal tenant user and
 *      the denial renders as a 404 (no console existence oracle) — so a non-admin
 *      can't reach /api/platform/plan.
 *   2. applyPlanChange (the route's operation) moves the plan, writes a
 *      plan_events audit row, and grants the NEW plan's monthly allowance.
 *   3. The allowance grant is idempotent per calendar month (grant-allowance-now
 *      is a no-op once this period is already credited).
 *   4. An unknown tenant id is a PlanTargetNotFoundError → the same 404 posture.
 *
 * The route handlers themselves import the `@/` alias (guard/auth), which the
 * vitest runner does not resolve, so — per the repo convention — the DB logic
 * lives in `_lib` and is tested directly, and the gate is tested at the guard.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  getAppDb,
  tenantMembers,
  tenants,
  user as userTable,
  withTenant,
} from "@chaty/db";
import { currentPeriod, drizzleOperators, getTenantPlanState, PLANS } from "@chaty/core";
import {
  PlatformForbiddenError,
  platformResponse,
  resolvePlatformAdmin,
} from "../../../../lib/platform/guard";
import {
  grantPlatformAdminByUserId,
  revokePlatformAdminByUserId,
} from "../../../../lib/platform/admins";
import { getPlanEvents } from "../../../platform/_lib/plans";
import {
  applyGrantAllowance,
  applyPlanChange,
  PlanTargetNotFoundError,
  platformActor,
} from "./_lib";

const createdTenantIds: string[] = [];
const createdUserIds: string[] = [];

async function createUser(): Promise<string> {
  const suffix = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
  const id = `u_${suffix}`;
  await getAppDb()
    .insert(userTable)
    .values({ id, name: `Plan ${suffix}`, email: `${suffix}@example.test` });
  createdUserIds.push(id);
  return id;
}

/** A fresh tenant on the default 'trial' plan, status 'active', no allowance yet. */
async function createTenant(): Promise<string> {
  const suffix = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
  const [row] = await getAppDb()
    .insert(tenants)
    .values({
      name: `Plan Test ${suffix}`,
      slug: `plan-test-${suffix}`,
      publicKey: `pk_test_plan_${suffix}`,
      settings: {},
    })
    .returning({ id: tenants.id });
  const tenantId = row!.id;
  createdTenantIds.push(tenantId);
  return tenantId;
}

async function createTenantMembership(userId: string): Promise<string> {
  const tenantId = await createTenant();
  await withTenant(tenantId, (tx) =>
    tx.insert(tenantMembers).values({ tenantId, userId, role: "owner" }),
  );
  return tenantId;
}

/** The cached credit balance for a throwaway tenant (RLS-exempt root read is fine). */
async function creditBalance(tenantId: string): Promise<number> {
  const { sql } = drizzleOperators();
  const res = await getAppDb().execute<{ b: number | string }>(
    sql`select credit_balance as b from tenants where id = ${tenantId}`,
  );
  return Number((res.rows[0] as { b: number | string } | undefined)?.b ?? 0);
}

afterAll(async () => {
  const { sql } = drizzleOperators();
  const db = getAppDb();
  for (const id of createdTenantIds) await db.execute(sql`delete from tenants where id = ${id}`);
  for (const id of createdUserIds) await db.execute(sql`delete from "user" where id = ${id}`);
  await import("@chaty/db").then((m) => m.closePools());
});

describe("the platform-admin gate (what /api/platform/plan runs first)", () => {
  let normalUserId: string;
  let adminUserId: string;

  beforeAll(async () => {
    normalUserId = await createUser();
    await createTenantMembership(normalUserId); // a real, ordinary tenant owner
    adminUserId = await createUser();
    await grantPlatformAdminByUserId(adminUserId);
  });

  afterAll(async () => {
    await revokePlatformAdminByUserId(adminUserId);
  });

  it("denies a normal tenant user → PlatformForbiddenError → HTTP 404", async () => {
    const err = await resolvePlatformAdmin(normalUserId).catch((e) => e);
    expect(err).toBeInstanceOf(PlatformForbiddenError);
    const res = platformResponse(err);
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("not_found");
  });

  it("denies an absent (logged-out) session user", async () => {
    await expect(resolvePlatformAdmin(null)).rejects.toBeInstanceOf(PlatformForbiddenError);
  });

  it("allows a seeded platform admin", async () => {
    await expect(resolvePlatformAdmin(adminUserId)).resolves.toBe(adminUserId);
  });
});

describe("platformActor", () => {
  it("builds an audited actor from the admin email, falling back to the id", () => {
    expect(platformActor({ email: "founder@chaty.ge", userId: "u_1" })).toBe(
      "platform-admin:founder@chaty.ge",
    );
    expect(platformActor({ email: null, userId: "u_1" })).toBe("platform-admin:u_1");
    expect(platformActor({ email: "  ", userId: "u_1" })).toBe("platform-admin:u_1");
  });
});

describe("applyPlanChange (the set-plan operation)", () => {
  it("moves the plan, writes plan_events, and grants the new plan's allowance", async () => {
    const tenantId = await createTenant();
    const before = await getTenantPlanState(tenantId);
    expect(before.plan).toBe("trial");
    expect(await creditBalance(tenantId)).toBe(0);

    const actor = platformActor({ email: "founder@chaty.ge", userId: "u_admin" });
    const result = await applyPlanChange({
      tenantId,
      planId: "starter",
      actor,
      reason: "pilot onboarding",
    });

    // Plan moved.
    expect(result.fromPlan).toBe("trial");
    expect(result.toPlan).toBe("starter");
    expect(result.changed).toBe(true);
    const after = await getTenantPlanState(tenantId);
    expect(after.plan).toBe("starter");
    expect(after.subscriptionStatus).toBe("active");
    expect(after.allowanceGrantedPeriod).toBe(currentPeriod());

    // Allowance granted (the starter config allowance) and balance bumped.
    const allowance = PLANS.starter.monthlyCreditAllowance;
    expect(result.allowance?.granted).toBe(true);
    expect(result.allowance?.credits).toBe(allowance);
    expect(await creditBalance(tenantId)).toBe(allowance);

    // Exactly one audit row, from → to, with the actor + reason.
    const events = await getPlanEvents(tenantId);
    expect(events.length).toBe(1);
    expect(events[0]!.fromPlan).toBe("trial");
    expect(events[0]!.toPlan).toBe("starter");
    expect(events[0]!.actor).toBe(actor);
    expect(events[0]!.reason).toBe("pilot onboarding");

    // The allowance is a traceable ledger row, not counted as revenue.
    const { sql } = drizzleOperators();
    const ledger = await withTenant(tenantId, (tx) =>
      tx.execute<{ delta: number | string; reason: string }>(sql`
        select delta, reason from credit_ledger
         where tenant_id = ${tenantId} and ref = ${`allowance:${currentPeriod()}`}`),
    );
    expect(ledger.rows.length).toBe(1);
    expect(Number((ledger.rows[0] as { delta: number | string }).delta)).toBe(allowance);
    expect((ledger.rows[0] as { reason: string }).reason).toBe("adjustment");
  });

  it("records a null reason when none is given", async () => {
    const tenantId = await createTenant();
    await applyPlanChange({ tenantId, planId: "pro", actor: "platform-admin:x" });
    const events = await getPlanEvents(tenantId);
    expect(events[0]!.toPlan).toBe("pro");
    expect(events[0]!.reason).toBeNull();
  });
});

describe("applyGrantAllowance (grant-allowance-now, idempotent per period)", () => {
  it("is a no-op once the plan set already granted this period's allowance", async () => {
    const tenantId = await createTenant();
    await applyPlanChange({ tenantId, planId: "starter", actor: "platform-admin:x" });
    const balanceAfterSet = await creditBalance(tenantId);

    const again = await applyGrantAllowance(tenantId);
    expect(again.granted).toBe(false);
    expect(again.reason).toBe("already_granted");
    // Balance unchanged — no double-credit.
    expect(await creditBalance(tenantId)).toBe(balanceAfterSet);
  });
});

describe("unknown tenant → PlanTargetNotFoundError (the 404 posture)", () => {
  const ghost = "99999999-9999-4999-8999-999999999999";

  it("applyPlanChange rejects for an unknown tenant", async () => {
    await expect(
      applyPlanChange({ tenantId: ghost, planId: "pro", actor: "platform-admin:x" }),
    ).rejects.toBeInstanceOf(PlanTargetNotFoundError);
  });

  it("applyGrantAllowance rejects for an unknown tenant", async () => {
    await expect(applyGrantAllowance(ghost)).rejects.toBeInstanceOf(PlanTargetNotFoundError);
  });
});
