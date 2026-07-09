/**
 * DELETE /api/admin/documents/:id — hard delete: row, chunks (FK cascade),
 * and the raw storage file under UPLOADS_DIR.
 *
 * Cross-tenant, unknown, and synthetic-catalog ids answer 404 uniformly:
 * under the caller's RLS context a foreign row is indistinguishable from a
 * missing one (SPEC §3 item 4).
 */
import { deleteDocument } from "@chaty/core";
import { type NextRequest, NextResponse } from "next/server";
import { requireTenant } from "../../../../../lib/guard";
import { notFound, withRouteErrors } from "../_lib";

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
    const deleted = await deleteDocument(tenant.id, id);
    if (!deleted) return notFound();
    return NextResponse.json({ ok: true, id: deleted.id });
  });
}
