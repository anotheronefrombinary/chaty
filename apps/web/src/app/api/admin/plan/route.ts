/**
 * GET /api/admin/plan  (SPEC §11.5 / §15.2)
 * → { current: { plan, limits, usage vs limit, monthly allowance, period end,
 *       subscription_status, features }, plans: [full catalog], gateway }
 *
 * The Billing page's plan data source. Session + tenant scoped; RLS makes every
 * usage count the caller's own tenant by construction, and the plan is read
 * server-side (never a client-sent value). Thin: requireTenant → buildPlanStatus.
 */
import { NextResponse } from "next/server";
import { requireTenant } from "@/lib/guard";
import { withBillingRouteErrors } from "../billing/_lib";
import { buildPlanStatus } from "./_lib";

export async function GET(): Promise<Response> {
  return withBillingRouteErrors(async () => {
    const { tenant } = await requireTenant();
    return NextResponse.json(await buildPlanStatus(tenant.id));
  });
}
