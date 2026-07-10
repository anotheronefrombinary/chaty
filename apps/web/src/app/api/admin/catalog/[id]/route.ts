/**
 * DELETE /api/admin/catalog/:id — disconnect a store (SPEC §11.2). Removes the
 * connection row; synced products stay (the tenant can delete them separately).
 * A missing/foreign id is a uniform 404 (RLS-invisible → not yours == does not
 * exist).
 */
import { NextResponse } from "next/server";
import { requireTenant } from "@/lib/guard";
import { disconnectCatalog } from "../_lib";
import { notFound, withRouteErrors } from "../http";

export async function DELETE(
  _request: Request,
  ctx: { params: Promise<{ id: string }> },
): Promise<Response> {
  return withRouteErrors(async () => {
    const { tenant } = await requireTenant();
    const { id } = await ctx.params;
    const ok = await disconnectCatalog(tenant.id, id);
    if (!ok) return notFound("Catalog connection not found.");
    return NextResponse.json({ ok: true });
  });
}
