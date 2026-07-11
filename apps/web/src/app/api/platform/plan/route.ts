/**
 * POST /api/platform/plan — manually SET a tenant's subscription plan (SPEC
 * §11.5 / §15.4). The PRIVILEGED pilot path: onboard a paying pilot onto a plan
 * before a merchant-of-record gateway exists. NOT a charge — it moves the plan,
 * writes the plan_events audit row, and grants the new plan's monthly allowance.
 *
 * Body: { tenantId: uuid, planId: 'trial'|'starter'|'pro', reason?: string }.
 *
 * Gated by requirePlatformAdmin — a non-admin (or logged-out) caller gets a
 * plain 404 (withPlatformRoute → platformResponse), never a 401/403, so the
 * console's existence is not revealed. An unknown tenant id is the SAME 404.
 * This is a plan change that grants access + credits, so the platform-admin gate
 * (never a client-sent plan) is the whole security boundary.
 */
import { NextResponse } from "next/server";
import { PlatformForbiddenError, requirePlatformAdmin } from "@/lib/platform/guard";
import { withPlatformRoute } from "../_lib";
import {
  applyPlanChange,
  PlanTargetNotFoundError,
  platformActor,
  setPlanSchema,
} from "./_lib";

export async function POST(request: Request): Promise<Response> {
  return withPlatformRoute(async () => {
    const ctx = await requirePlatformAdmin();
    const raw = await request.json().catch(() => ({}));
    const { tenantId, planId, reason } = setPlanSchema.parse(raw);
    const actor = platformActor({ email: ctx.user.email, userId: ctx.adminUserId });

    try {
      const result = await applyPlanChange({
        tenantId,
        planId,
        actor,
        reason: reason && reason.length > 0 ? reason : undefined,
      });
      return NextResponse.json({
        ok: true,
        fromPlan: result.fromPlan,
        toPlan: result.toPlan,
        changed: result.changed,
        subscriptionStatus: result.tenant.subscriptionStatus,
        planPeriodEnd: result.tenant.planPeriodEnd,
        allowance: result.allowance ?? null,
      });
    } catch (err) {
      // Unknown/foreign tenant → the same 404 posture as any other resource.
      if (err instanceof PlanTargetNotFoundError) throw new PlatformForbiddenError();
      throw err;
    }
  });
}
