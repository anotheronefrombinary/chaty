/**
 * GET  /api/admin/promotions — the tenant's promotions ({ items } envelope).
 * POST /api/admin/promotions — create (promotionCreateSchema in the service; the
 *   §2 config union enforces REQUIRED currency on amount-bearing types → 400).
 * Thin per CLAUDE.md: requireTenant() → core service (withTenant) → JSON.
 * Duplicate code → 409 (CoreError conflict).
 */
import { createPromotion, listPromotions } from "@chaty/core";
import { type NextRequest, NextResponse } from "next/server";
import { requireTenant } from "../../../../lib/guard";
import { readJsonBody, withRouteErrors } from "../products/_lib";

export async function GET(): Promise<Response> {
  return withRouteErrors(async () => {
    const { tenant } = await requireTenant();
    return NextResponse.json({ items: await listPromotions(tenant.id) });
  });
}

export async function POST(request: NextRequest): Promise<Response> {
  return withRouteErrors(async () => {
    const { tenant } = await requireTenant();
    const body = await readJsonBody(request);
    const promotion = await createPromotion(tenant.id, body);
    return NextResponse.json(promotion, { status: 201 });
  });
}
