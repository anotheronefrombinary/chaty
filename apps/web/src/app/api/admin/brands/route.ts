/**
 * GET  /api/admin/brands — the tenant's brands (+productCount), canonical
 *                          { items } envelope.
 * POST /api/admin/brands — create (brandInputSchema, validated in the service).
 * Thin per CLAUDE.md: requireTenant() → core service (withTenant) → JSON.
 */
import { createBrand, listBrands } from "@chaty/core";
import { type NextRequest, NextResponse } from "next/server";
import { requireTenant } from "../../../../lib/guard";
import { readJsonBody, withRouteErrors } from "../products/_lib";

export async function GET(): Promise<Response> {
  return withRouteErrors(async () => {
    const { tenant } = await requireTenant();
    return NextResponse.json({ items: await listBrands(tenant.id) });
  });
}

export async function POST(request: NextRequest): Promise<Response> {
  return withRouteErrors(async () => {
    const { tenant } = await requireTenant();
    const body = await readJsonBody(request);
    const brand = await createBrand(tenant.id, body);
    return NextResponse.json(brand, { status: 201 });
  });
}
