/**
 * DELETE /api/admin/product-tags/:id — delete a tag (links cascade). Foreign/
 * unknown ids → 404 uniformly (RLS — SPEC §3 item 4).
 */
import { deleteProductTag } from "@chaty/core";
import { type NextRequest, NextResponse } from "next/server";
import { requireTenant } from "../../../../../lib/guard";
import { notFound, withRouteErrors } from "../../products/_lib";

interface RouteContext {
  params: Promise<{ id: string }>;
}

export async function DELETE(_request: NextRequest, context: RouteContext): Promise<Response> {
  return withRouteErrors(async () => {
    const { tenant } = await requireTenant();
    const { id } = await context.params;
    const result = await deleteProductTag(tenant.id, id);
    if (!result) return notFound();
    return NextResponse.json({ ok: true, ...result });
  });
}
