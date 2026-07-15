/**
 * GET  /api/admin/product-tags — the tenant's product tags ({ items } envelope).
 * POST /api/admin/product-tags — create (productTagInputSchema in the service).
 * Thin per CLAUDE.md: requireTenant() → core service (withTenant) → JSON.
 */
import { createProductTag, listProductTags } from "@chaty/core";
import { type NextRequest, NextResponse } from "next/server";
import { requireTenant } from "../../../../lib/guard";
import { readJsonBody, withRouteErrors } from "../products/_lib";

export async function GET(): Promise<Response> {
  return withRouteErrors(async () => {
    const { tenant } = await requireTenant();
    return NextResponse.json({ items: await listProductTags(tenant.id) });
  });
}

export async function POST(request: NextRequest): Promise<Response> {
  return withRouteErrors(async () => {
    const { tenant } = await requireTenant();
    const body = await readJsonBody(request);
    const tag = await createProductTag(tenant.id, body);
    return NextResponse.json(tag, { status: 201 });
  });
}
