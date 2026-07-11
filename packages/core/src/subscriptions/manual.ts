/**
 * SPEC §11.5 — setTenantPlan (the privileged plan-set) + the ManualGateway.
 *
 * setTenantPlan is the ONE privileged write that grants access/credits: it
 * moves tenants.plan, appends a plan_events audit row, and resets the period +
 * allowance marker — all in one withTenant transaction. It must be gated by the
 * CALLER (platform-admin for manual/pilot sets; the gateway webhook for
 * owner-initiated upgrades once a merchant-of-record exists). It NEVER charges.
 *
 * ManualGateway is the concrete SubscriptionGateway for pilots: no checkout, no
 * portal, no webhooks — its setPlan(...) simply calls setTenantPlan (no charge).
 */
import { planEvents, tenants, withTenant } from "@chaty/db";
import { z } from "zod";
import { drizzleOperators } from "../products/operators";
import { getPlan, PLAN_IDS, type PlanId } from "../plans/config";
import { grantMonthlyAllowance, type GrantAllowanceResult } from "./allowance";
import {
  subscriptionStatusSchema,
  type GatewayTenant,
  type SubscriptionGateway,
  type SubscriptionStatus,
} from "./gateway";

const planIdSchema = z.enum(PLAN_IDS);
const actorSchema = z.string().trim().min(1).max(255);
const reasonSchema = z.string().trim().min(1).max(1000);

/** now + `days` (UTC-safe: pure epoch arithmetic). */
function addDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * 86_400_000);
}

/** now + one calendar month (UTC). */
function addOneMonth(date: Date): Date {
  const d = new Date(date.getTime());
  d.setUTCMonth(d.getUTCMonth() + 1);
  return d;
}

/**
 * Default period end for a plan set: trial → now + trialDays; paid → now + 1
 * calendar month. A real gateway overwrites this on each renewal webhook; for a
 * manual/pilot set it is a sensible approximation.
 */
function defaultPeriodEnd(planId: PlanId, now: Date): Date {
  const cfg = getPlan(planId);
  return planId === "trial" && cfg.trialDays > 0
    ? addDays(now, cfg.trialDays)
    : addOneMonth(now);
}

/** Default subscription standing for a plan set: trial → 'trialing', paid → 'active'. */
function defaultStatus(planId: PlanId): SubscriptionStatus {
  return planId === "trial" ? "trialing" : "active";
}

export interface SetTenantPlanOptions {
  /**
   * Gateway subscription id to persist. `undefined` leaves it unchanged;
   * `null` clears it (a manual/pilot set carries no charge → typically null).
   */
  subscriptionId?: string | null;
  /** Reported standing; defaults to trialing (trial) / active (paid). */
  subscriptionStatus?: SubscriptionStatus;
  /** Period end override; `undefined` computes a default, `null` clears it. */
  periodEnd?: Date | null;
  /** Injected clock for deterministic tests. */
  now?: Date;
  /**
   * Grant the NEW plan's monthly allowance immediately after the set (default
   * true) so a pilot upgrade lands credits at once. Idempotent per period (the
   * set resets the allowance marker, so this grants the new plan's allowance
   * for the current month). Best-effort: a grant failure never undoes the plan
   * change — the grantAllowancesDue sweep is the backstop.
   */
  grantAllowance?: boolean;
}

export interface SetTenantPlanResult {
  /** The updated tenant row (camelCase; includes the new plan/subscription fields). */
  tenant: GatewayTenant;
  /** The plan before this change (null only if the row somehow had none). */
  fromPlan: string | null;
  /** The plan after this change. */
  toPlan: PlanId;
  /** true iff the plan id actually changed (false = a same-plan renew). */
  changed: boolean;
  /** The allowance grant result, when grantAllowance ran (else undefined). */
  allowance?: GrantAllowanceResult;
}

/**
 * PRIVILEGED. Set a tenant's plan, audit it, and reset the period + allowance
 * marker — atomically. Gate this at the caller (platform-admin / gateway).
 *
 * Writes, in one withTenant(tenantId) transaction:
 *   - plan_events: { from_plan: current, to_plan: planId, actor, reason }
 *   - tenants: plan, subscription_id, subscription_status, plan_period_end,
 *     allowance_granted_period := NULL (so the new plan's allowance is grantable
 *     this period)
 * then, unless disabled, grants the new plan's monthly allowance (best-effort).
 */
export async function setTenantPlan(
  tenantId: string,
  planId: PlanId,
  actor: string,
  reason?: string,
  options: SetTenantPlanOptions = {},
): Promise<SetTenantPlanResult> {
  const plan = planIdSchema.parse(planId);
  const actorClean = actorSchema.parse(actor);
  const reasonClean =
    reason === undefined ? null : reasonSchema.parse(reason);
  const status = options.subscriptionStatus
    ? subscriptionStatusSchema.parse(options.subscriptionStatus)
    : defaultStatus(plan);
  const now = options.now ?? new Date();
  const periodEnd =
    options.periodEnd !== undefined ? options.periodEnd : defaultPeriodEnd(plan, now);

  const { eq } = drizzleOperators();

  const core = await withTenant(tenantId, async (tx) => {
    const current = await tx.query.tenants.findFirst({
      where: (t, { eq: eqOp }) => eqOp(t.id, tenantId),
    });
    if (!current) {
      throw new Error(`setTenantPlan: tenant ${tenantId} not found`);
    }
    const fromPlan = current.plan ?? null;
    const planChanged = fromPlan !== plan;
    const subscriptionId =
      options.subscriptionId !== undefined
        ? options.subscriptionId
        : current.subscriptionId ?? null;

    await tx.insert(planEvents).values({
      tenantId,
      fromPlan,
      toPlan: plan,
      actor: actorClean,
      reason: reasonClean,
    });

    const [updated] = await tx
      .update(tenants)
      .set({
        plan,
        subscriptionId,
        subscriptionStatus: status,
        planPeriodEnd: periodEnd,
        // Only re-open this period's allowance on an ACTUAL plan change — a
        // same-plan re-set must NOT clear the marker, or it would grant the
        // monthly allowance again and double-credit within the month.
        ...(planChanged ? { allowanceGrantedPeriod: null } : {}),
      })
      .where(eq(tenants.id, tenantId))
      .returning();
    if (!updated) {
      throw new Error(`setTenantPlan: update of tenant ${tenantId} returned no row`);
    }
    return { tenant: updated, fromPlan, planChanged };
  });

  const result: SetTenantPlanResult = {
    tenant: core.tenant,
    fromPlan: core.fromPlan,
    toPlan: plan,
    changed: core.planChanged,
  };

  // Grant only on a real change — grantMonthlyAllowance is idempotent per period
  // anyway (the marker), but skipping the call on a same-plan re-set makes the
  // no-double-credit invariant explicit.
  if (options.grantAllowance !== false && core.planChanged) {
    try {
      result.allowance = await grantMonthlyAllowance(tenantId, { now });
    } catch {
      // Best-effort: the plan is already set; the grantAllowancesDue sweep will
      // grant the (idempotent, per-period) allowance on its next run.
    }
  }
  return result;
}

/**
 * The pilot/manual gateway (SPEC §11.5). Implements SubscriptionGateway but
 * supports NONE of the payment methods — setPlan just calls setTenantPlan with
 * no charge. When a real merchant-of-record lands, a sibling gateway implements
 * createCheckout/portalUrl/cancel/applyWebhook and this one stays for admin
 * pilot overrides.
 */
export class ManualGateway implements SubscriptionGateway {
  readonly id = "manual";

  /**
   * Set a tenant's plan directly (no charge). Thin wrapper over the privileged
   * setTenantPlan — the caller (platform console) is responsible for the
   * platform-admin gate.
   */
  setPlan(
    tenantId: string,
    planId: PlanId,
    actor: string,
    reason?: string,
    options?: SetTenantPlanOptions,
  ): Promise<SetTenantPlanResult> {
    return setTenantPlan(tenantId, planId, actor, reason, options);
  }
}

/** Convenience: a shared ManualGateway instance for pilots. */
export const manualGateway = new ManualGateway();
