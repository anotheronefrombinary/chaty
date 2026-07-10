/**
 * DELETE /api/admin/tags/:tagId — delete a tag; its conversation/end-user joins
 * cascade (FK on delete cascade). Cross-tenant or unknown ids answer 404
 * uniformly (RLS makes a foreign row indistinguishable from a missing one).
 */
import { type NextRequest, NextResponse } from "next/server";
import { requireTenant } from "@/lib/guard";
import { deleteTag, withRouteErrors } from "../_lib";

interface RouteContext {
  params: Promise<{ tagId: string }>;
}

export async function DELETE(
  _request: NextRequest,
  context: RouteContext,
): Promise<Response> {
  return withRouteErrors(async () => {
    const { tenant } = await requireTenant();
    const { tagId } = await context.params;
    await deleteTag(tenant.id, tagId);
    return NextResponse.json({ ok: true });
  });
}
