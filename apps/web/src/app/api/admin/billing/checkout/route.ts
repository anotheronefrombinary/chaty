/**
 * POST /api/admin/billing/checkout  (SPEC §5.1/§6)
 * Body: { packId }  →  { url }  (Stripe Checkout URL) or 503 billing_not_configured.
 *
 * Owner-only. The server derives price + credits from CREDIT_PACKS by id; the
 * client never sends money. Thin per CLAUDE.md: requireTenant → validate →
 * createCheckoutSession → respond.
 */
import { packIdSchema } from "@chaty/core";
import { type NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { GuardError, requireTenant } from "@/lib/guard";
import { createCheckoutSession, readJsonBody, withBillingRouteErrors } from "../_lib";

const checkoutBodySchema = z.strictObject({ packId: packIdSchema });

export async function POST(request: NextRequest): Promise<Response> {
  return withBillingRouteErrors(async () => {
    const { tenant, role } = await requireTenant();
    if (role !== "owner") {
      throw new GuardError(403, "forbidden", "Only the workspace owner can buy credits.");
    }
    const { packId } = checkoutBodySchema.parse(await readJsonBody(request));
    const { url } = await createCheckoutSession(tenant.id, packId);
    return NextResponse.json({ url });
  });
}
