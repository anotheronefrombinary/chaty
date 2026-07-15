/**
 * PATCH  /api/admin/categories/:id — rename / reparent / reposition. Cycle or
 *                                     depth>6 → 422 unprocessable (CoreError).
 * DELETE /api/admin/categories/:id — reparent children, strip from promotions,
 *                                     refresh denorms → { ok, reparented,
 *                                     promotionsDeactivated }.
 * Foreign/unknown ids answer 404 uniformly (RLS: a foreign row reads as
 * nonexistent under the caller's GUC — SPEC §3 item 4).
 */
import { deleteCategory, updateCategory } from "@chaty/core";
import { type NextRequest, NextResponse } from "next/server";
import { requireTenant } from "../../../../../lib/guard";
import { notFound, readJsonBody, withRouteErrors } from "../../products/_lib";

interface RouteContext {
  params: Promise<{ id: string }>;
}

export async function PATCH(request: NextRequest, context: RouteContext): Promise<Response> {
  return withRouteErrors(async () => {
    const { tenant } = await requireTenant();
    const { id } = await context.params;
    const body = await readJsonBody(request);
    const category = await updateCategory(tenant.id, id, body);
    if (!category) return notFound();
    return NextResponse.json(category);
  });
}

export async function DELETE(_request: NextRequest, context: RouteContext): Promise<Response> {
  return withRouteErrors(async () => {
    const { tenant } = await requireTenant();
    const { id } = await context.params;
    const result = await deleteCategory(tenant.id, id);
    if (!result) return notFound();
    return NextResponse.json({ ok: true, ...result });
  });
}
