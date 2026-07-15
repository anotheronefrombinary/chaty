/**
 * PATCH  /api/admin/promotions/:id — partial update (config re-validated against
 *                                    the effective type in the service).
 * DELETE /api/admin/promotions/:id — delete → { ok: true }.
 * Foreign/unknown ids → 404 uniformly (RLS — SPEC §3 item 4).
 */
import { deletePromotion, updatePromotion } from "@chaty/core";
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
    const promotion = await updatePromotion(tenant.id, id, body);
    if (!promotion) return notFound();
    return NextResponse.json(promotion);
  });
}

export async function DELETE(_request: NextRequest, context: RouteContext): Promise<Response> {
  return withRouteErrors(async () => {
    const { tenant } = await requireTenant();
    const { id } = await context.params;
    const deleted = await deletePromotion(tenant.id, id);
    if (!deleted) return notFound();
    return NextResponse.json({ ok: true });
  });
}
