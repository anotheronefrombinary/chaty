/**
 * DELETE /api/admin/channels/:id — disconnect a customer channel (SPEC §11.1,
 * SP1 §10). Telegram detaches its webhook (best-effort) and the row is marked
 * `disabled` (kept so conversation history stays attributable); Meta-family
 * rows (whatsapp/messenger/instagram) first unsubscribe from Graph
 * `subscribed_apps` (best-effort — see _lib.ts's disconnectChannel), then are
 * marked disabled. A missing/foreign id is a uniform 404 (RLS-invisible → not
 * yours == does not exist).
 */
import { NextResponse } from "next/server";
import { requireTenant } from "@/lib/guard";
import { disconnectChannel } from "../_lib";
import { notFound, withRouteErrors } from "../http";

export async function DELETE(
  _request: Request,
  ctx: { params: Promise<{ id: string }> },
): Promise<Response> {
  return withRouteErrors(async () => {
    const { tenant } = await requireTenant();
    const { id } = await ctx.params;
    const ok = await disconnectChannel(tenant.id, id);
    if (!ok) return notFound("Channel connection not found.");
    return NextResponse.json({ ok: true });
  });
}
