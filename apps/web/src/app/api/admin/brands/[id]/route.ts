/**
 * PATCH  /api/admin/brands/:id — rename / logo / description (denorm rewritten).
 * DELETE /api/admin/brands/:id — NULL brand on products, strip from promotions →
 *                                { ok, productsCleared, promotionsDeactivated }.
 * Foreign/unknown ids → 404 uniformly (RLS — SPEC §3 item 4).
 */
import { deleteBrand, updateBrand } from "@chaty/core";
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
    const brand = await updateBrand(tenant.id, id, body);
    if (!brand) return notFound();
    return NextResponse.json(brand);
  });
}

export async function DELETE(_request: NextRequest, context: RouteContext): Promise<Response> {
  return withRouteErrors(async () => {
    const { tenant } = await requireTenant();
    const { id } = await context.params;
    const result = await deleteBrand(tenant.id, id);
    if (!result) return notFound();
    return NextResponse.json({ ok: true, ...result });
  });
}
