/**
 * POST /api/platform/plan/allowance — grant a tenant's monthly credit allowance
 * NOW (SPEC §11.5 / §15.4 deliverable 3). A one-shot admin action for the same
 * grant the worker-cron sweep runs nightly: idempotent per calendar month, so a
 * tenant already credited this period is a harmless no-op.
 *
 * Body: { tenantId: uuid }. Gated by requirePlatformAdmin — a non-admin gets a
 * plain 404, and an unknown tenant id is the SAME 404 (no existence oracle).
 */
import { NextResponse } from "next/server";
import { PlatformForbiddenError, requirePlatformAdmin } from "@/lib/platform/guard";
import { withPlatformRoute } from "../../_lib";
import { applyGrantAllowance, grantAllowanceSchema, PlanTargetNotFoundError } from "../_lib";

export async function POST(request: Request): Promise<Response> {
  return withPlatformRoute(async () => {
    await requirePlatformAdmin();
    const raw = await request.json().catch(() => ({}));
    const { tenantId } = grantAllowanceSchema.parse(raw);

    try {
      const result = await applyGrantAllowance(tenantId);
      return NextResponse.json({ ok: true, ...result });
    } catch (err) {
      if (err instanceof PlanTargetNotFoundError) throw new PlatformForbiddenError();
      throw err;
    }
  });
}
