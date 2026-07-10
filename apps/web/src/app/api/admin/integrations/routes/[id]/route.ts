/**
 * DELETE /api/admin/integrations/routes/:id — remove a notification route
 * (SPEC §14.4). Cross-tenant / unknown ids answer 404 uniformly (RLS makes a
 * foreign row read as nonexistent under the caller's GUC, §3 item 4).
 */
import { type NextRequest, NextResponse } from "next/server";
import { requireTenant } from "@/lib/guard";
import { deleteNotificationRoute } from "../../_lib";
import { notFound, withRouteErrors } from "../../http";

interface RouteContext {
  params: Promise<{ id: string }>;
}

export async function DELETE(
  _request: NextRequest,
  context: RouteContext,
): Promise<Response> {
  return withRouteErrors(async () => {
    const { tenant } = await requireTenant();
    const { id } = await context.params;
    const removed = await deleteNotificationRoute(tenant.id, id);
    if (!removed) return notFound("Notification route not found.");
    return NextResponse.json({ ok: true });
  });
}
