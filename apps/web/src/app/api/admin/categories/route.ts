/**
 * GET  /api/admin/categories — the tenant's category tree (+productCount).
 * POST /api/admin/categories — create (name, parentId?, position?, …).
 * Thin per CLAUDE.md: requireTenant() → zod (inside the core service) → core
 * service (withTenant + the §1 tree advisory lock) → NextResponse.json.
 * Cycle/depth violations surface as 422 (CoreError 'unprocessable').
 */
import { createCategory, listCategoryTree } from "@chaty/core";
import { type NextRequest, NextResponse } from "next/server";
import { requireTenant } from "../../../../lib/guard";
import { readJsonBody, withRouteErrors } from "../products/_lib";

export async function GET(): Promise<Response> {
  return withRouteErrors(async () => {
    const { tenant } = await requireTenant();
    return NextResponse.json({ tree: await listCategoryTree(tenant.id) });
  });
}

export async function POST(request: NextRequest): Promise<Response> {
  return withRouteErrors(async () => {
    const { tenant } = await requireTenant();
    const body = await readJsonBody(request);
    const category = await createCategory(tenant.id, body);
    return NextResponse.json(category, { status: 201 });
  });
}
