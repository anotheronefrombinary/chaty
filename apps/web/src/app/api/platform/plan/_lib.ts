/**
 * Operations behind the platform plan-management routes (SPEC §11.5 / §15.4).
 *
 * SPLIT FROM route.ts on purpose: route handlers import the `@/` path alias
 * (guard, auth) which the vitest runner does not resolve, so the DB-touching
 * logic lives here — imports only @chaty/* + zod — and is unit-testable directly
 * (the repo convention: test the `_lib`, gate-test the guard). The route wires
 * requirePlatformAdmin (the 404 god-mode gate) around these.
 *
 * These are the PILOT/MANUAL plan controls (no gateway yet): setTenantPlan and
 * grantMonthlyAllowance are the privileged @chaty/core writes; the caller
 * (route) is responsible for the platform-admin gate.
 */
import { getAppDb } from "@chaty/db";
import {
  drizzleOperators,
  grantMonthlyAllowance,
  PLAN_IDS,
  setTenantPlan,
  type GrantAllowanceResult,
  type PlanId,
  type SetTenantPlanResult,
} from "@chaty/core";
import { z } from "zod";

/**
 * The target tenant does not exist. The route maps this to a
 * PlatformForbiddenError → HTTP 404, so a bad/foreign tenant id is
 * indistinguishable from "not allowed" (no existence oracle). Kept in this
 * module (not route.ts) so it carries no `@/` import and stays test-importable.
 */
export class PlanTargetNotFoundError extends Error {
  constructor(tenantId: string) {
    super(`plan target tenant not found: ${tenantId}`);
    this.name = "PlanTargetNotFoundError";
  }
}

/** POST /api/platform/plan body — set a tenant's plan manually (the pilot path). */
export const setPlanSchema = z.object({
  tenantId: z.uuid(),
  planId: z.enum(PLAN_IDS),
  // Optional free-text audit note; blank is coerced to "no reason" downstream.
  reason: z.string().trim().max(1000).optional(),
});
export type SetPlanBody = z.infer<typeof setPlanSchema>;

/** POST /api/platform/plan/allowance body — grant this period's allowance now. */
export const grantAllowanceSchema = z.object({ tenantId: z.uuid() });

/**
 * Build the plan_events.actor string from the verified platform-admin identity.
 * Prefer the admin's email (readable in the audit) and fall back to the user id;
 * always prefixed so a manual platform override is obvious next to
 * 'gateway:<provider>' / 'system' rows. Clamped to the column's 255-char bound.
 */
export function platformActor(identity: {
  email?: string | null;
  userId: string;
}): string {
  const who = identity.email?.trim() || identity.userId;
  return `platform-admin:${who}`.slice(0, 255);
}

/** tenants is the RLS-exempt root; a direct getAppDb existence check is sanctioned. */
async function assertTenantExists(tenantId: string): Promise<void> {
  const { sql } = drizzleOperators();
  const res = await getAppDb().execute(
    sql`select 1 as ok from tenants where id = ${tenantId} limit 1`,
  );
  if (res.rows.length === 0) throw new PlanTargetNotFoundError(tenantId);
}

export interface ApplyPlanChangeInput {
  tenantId: string;
  planId: PlanId;
  /** From platformActor(...) — the audited actor written to plan_events. */
  actor: string;
  /** Undefined when blank; setTenantPlan stores null. */
  reason?: string;
}

/**
 * Privileged manual plan set (the pilot onboarding path, no charge). Delegates
 * to @chaty/core setTenantPlan, which — in ONE withTenant transaction — appends
 * the plan_events audit row, moves tenants.plan, resets the period + allowance
 * marker, and (grantAllowance:true) grants the NEW plan's monthly allowance for
 * the current period. Throws PlanTargetNotFoundError for an unknown tenant.
 */
export async function applyPlanChange(
  input: ApplyPlanChangeInput,
): Promise<SetTenantPlanResult> {
  await assertTenantExists(input.tenantId);
  return setTenantPlan(input.tenantId, input.planId, input.actor, input.reason, {
    grantAllowance: true,
  });
}

/**
 * One-shot "grant this period's allowance now" (SPEC §11.5 deliverable). Thin
 * wrapper over grantMonthlyAllowance — idempotent per calendar month: a tenant
 * already credited this period is a no-op ({ granted:false, reason }). Throws
 * PlanTargetNotFoundError for an unknown tenant.
 */
export async function applyGrantAllowance(
  tenantId: string,
): Promise<GrantAllowanceResult> {
  await assertTenantExists(tenantId);
  return grantMonthlyAllowance(tenantId);
}
