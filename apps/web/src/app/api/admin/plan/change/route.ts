/**
 * POST /api/admin/plan/change  (SPEC §11.5 / §15.2)
 * Body: { plan }  →  { status: "redirect", url } | { status: "gateway_pending", … }
 *
 * Owner-only, gateway-agnostic. Since there is NO payment gateway yet, this does
 * NOT self-serve a paid upgrade: it redirects to a hosted checkout only when a
 * SubscriptionGateway with createCheckout is wired, else returns a clear
 * "contact us" gateway_pending state (200 — a valid state, not an error). Wiring
 * a merchant-of-record later flips resolveCheckoutGateway; this route is unchanged.
 */
import { PLAN_IDS } from "@chaty/core";
import { type NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { GuardError, requireTenant } from "@/lib/guard";
import { readJsonBody, withBillingRouteErrors } from "../../billing/_lib";
import { requestPlanChange, resolveCheckoutGateway } from "../_lib";

const changeBodySchema = z.strictObject({ plan: z.enum(PLAN_IDS) });

export async function POST(request: NextRequest): Promise<Response> {
  return withBillingRouteErrors(async () => {
    const { tenant, role } = await requireTenant();
    if (role !== "owner") {
      throw new GuardError(403, "forbidden", "Only the workspace owner can change the plan.");
    }
    const { plan } = changeBodySchema.parse(await readJsonBody(request));
    const gateway = resolveCheckoutGateway();
    return NextResponse.json(await requestPlanChange(tenant.id, plan, gateway));
  });
}
