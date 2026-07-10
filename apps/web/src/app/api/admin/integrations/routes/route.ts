/**
 * GET  /api/admin/integrations/routes — list this tenant's notification_routes.
 * POST /api/admin/integrations/routes — create/update a route by (event,channel)
 *      (SPEC §14.4). Used by the group/topic picker (telegram) + email routing.
 */
import { type NextRequest, NextResponse } from "next/server";
import { requireTenant } from "@/lib/guard";
import {
  listNotificationRoutes,
  upsertNotificationRoute,
  upsertRouteSchema,
} from "../_lib";
import { withRouteErrors } from "../http";

export async function GET(): Promise<Response> {
  return withRouteErrors(async () => {
    const { tenant } = await requireTenant();
    const items = await listNotificationRoutes(tenant.id);
    return NextResponse.json({ items });
  });
}

export async function POST(request: NextRequest): Promise<Response> {
  return withRouteErrors(async () => {
    const { tenant } = await requireTenant();
    const raw: unknown = await request.json().catch(() => ({}));
    const input = upsertRouteSchema.parse(raw);
    const route = await upsertNotificationRoute(tenant.id, input);
    return NextResponse.json(route, { status: 201 });
  });
}
