/**
 * GET    /api/admin/products/:id — product + variants
 * PATCH  /api/admin/products/:id — partial update / variant replacement
 * DELETE /api/admin/products/:id — DEACTIVATE (active=false); products are
 *                                  never hard-deleted through the API (§6)
 *
 * Cross-tenant or unknown ids answer 404 uniformly: under the caller's RLS
 * context a foreign row is indistinguishable from a missing one — no
 * 403-with-existence-leak (SPEC §3 item 4).
 */
import { deactivateProduct, getProduct, updateProduct } from "@chaty/core";
import { type NextRequest, NextResponse } from "next/server";
import { requireTenant } from "../../../../../lib/guard";
import { notFound, readJsonBody, withRouteErrors } from "../_lib";

interface RouteContext {
  params: Promise<{ id: string }>;
}

export async function GET(
  _request: NextRequest,
  context: RouteContext,
): Promise<Response> {
  return withRouteErrors(async () => {
    const { tenant } = await requireTenant();
    const { id } = await context.params;
    const product = await getProduct(tenant.id, id);
    if (!product) return notFound();
    return NextResponse.json(product);
  });
}

export async function PATCH(
  request: NextRequest,
  context: RouteContext,
): Promise<Response> {
  return withRouteErrors(async () => {
    const { tenant } = await requireTenant();
    const { id } = await context.params;
    const body = await readJsonBody(request);
    const product = await updateProduct(tenant.id, id, body);
    if (!product) return notFound();
    return NextResponse.json(product);
  });
}

export async function DELETE(
  _request: NextRequest,
  context: RouteContext,
): Promise<Response> {
  return withRouteErrors(async () => {
    const { tenant } = await requireTenant();
    const { id } = await context.params;
    const product = await deactivateProduct(tenant.id, id);
    if (!product) return notFound();
    return NextResponse.json({ ok: true, product });
  });
}
