/**
 * GET /api/admin/billing/packs  (SPEC §5.1 / §15.2 Billing page)
 * → { packs: CreditPack[] }
 *
 * The credit packs the Billing page renders as buy cards. Prices live in ONE
 * place — @chaty/core CREDIT_PACKS — so the client never hardcodes money; it
 * fetches the catalog and only ever names a pack id at checkout (the server
 * re-derives price + credits, CLAUDE.md: server recomputes all money).
 *
 * Session-guarded but not owner-only: any workspace member may see the catalog;
 * the owner gate lives on the checkout mutation.
 */
import { CREDIT_PACKS } from "@chaty/core";
import { NextResponse } from "next/server";
import { requireTenant } from "@/lib/guard";
import { withBillingRouteErrors } from "../_lib";

export async function GET(): Promise<Response> {
  return withBillingRouteErrors(async () => {
    await requireTenant();
    return NextResponse.json({ packs: CREDIT_PACKS });
  });
}
