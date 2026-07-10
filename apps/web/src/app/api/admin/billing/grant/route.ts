/**
 * POST /api/admin/billing/grant  (admin/testing affordance)
 * Body: { delta, ref? }  →  { granted, balance }
 *
 * Manual credit adjustment (reason='adjustment'). This is what lets credits be
 * demonstrated and corrected WITHOUT Stripe (the key-gating note in the brief).
 *
 * DOUBLE-GATED: owner role AND the ALLOW_ADMIN_CREDIT_GRANTS=1 env flag (default
 * OFF). This is a privileged money-mutating affordance — it is intentionally not
 * reachable in a normal deployment. The amount is still server-validated in
 * @chaty/core.grantAdjustment.
 */
import { grantAdjustment } from "@chaty/core";
import { type NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { GuardError, requireTenant } from "@/lib/guard";
import { readJsonBody, withBillingRouteErrors } from "../_lib";

const grantBodySchema = z.strictObject({
  delta: z.number().int().refine((n) => n !== 0, "delta must be a nonzero integer"),
  ref: z.string().min(1).max(255).optional(),
});

export async function POST(request: NextRequest): Promise<Response> {
  return withBillingRouteErrors(async () => {
    const { tenant, role } = await requireTenant();
    if (role !== "owner") {
      throw new GuardError(403, "forbidden", "Only the workspace owner can adjust credits.");
    }
    if (process.env.ALLOW_ADMIN_CREDIT_GRANTS !== "1") {
      throw new GuardError(
        403,
        "grants_disabled",
        "Manual credit grants are disabled (set ALLOW_ADMIN_CREDIT_GRANTS=1 to enable).",
      );
    }
    const body = grantBodySchema.parse(await readJsonBody(request));
    const result = await grantAdjustment(tenant.id, body);
    return NextResponse.json({ granted: result.granted, balance: result.balance });
  });
}
