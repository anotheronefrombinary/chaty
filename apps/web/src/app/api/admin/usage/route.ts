/**
 * GET /api/admin/usage  (SPEC §6)
 * → { balance, repliesByDay[30], creditsPurchased, creditsUsed, topQuestions }
 *
 * The Overview page's data source (§15.2). Session + tenant scoped; RLS makes
 * every read the caller's own tenant by construction. Thin: requireTenant →
 * getUsage → respond.
 */
import { getUsage } from "@chaty/core";
import { NextResponse } from "next/server";
import { requireTenant } from "@/lib/guard";
import { withBillingRouteErrors } from "../billing/_lib";

export async function GET(): Promise<Response> {
  return withBillingRouteErrors(async () => {
    const { tenant } = await requireTenant();
    return NextResponse.json(await getUsage(tenant.id));
  });
}
