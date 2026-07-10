/**
 * GET /api/admin/orders/connections — whether the tenant's Telegram / Google
 * Sheets sync channels are linked (SPEC §15.2 "connection banners"). Read-only
 * over notification_routes; requireTenant() → getOrderConnections (withTenant).
 */
import { NextResponse } from "next/server";
import { requireTenant } from "@/lib/guard";
import { getOrderConnections, type OrderConnections } from "../_lib";
import { withRouteErrors } from "../http";

export async function GET(): Promise<Response> {
  return withRouteErrors(async () => {
    const { tenant } = await requireTenant();
    const body: OrderConnections = await getOrderConnections(tenant.id);
    return NextResponse.json(body);
  });
}
