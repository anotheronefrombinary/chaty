/**
 * GET  /api/admin/products — list (query: search|q, active, page, pageSize)
 * POST /api/admin/products — create (body: CreateProductInput)
 *
 * Thin per CLAUDE.md: requireTenant() → zod parse (inside the core service)
 * → core service (which opens withTenant itself) → NextResponse.json.
 */
import { countProducts, createProduct, listProducts, listProductsQuerySchema } from "@chaty/core";
import { type NextRequest, NextResponse } from "next/server";
import { requireTenant } from "../../../../lib/guard";
import { requireWithinLimit } from "../../../../lib/entitlements";
import { readJsonBody, withRouteErrors } from "./_lib";

export async function GET(request: NextRequest): Promise<Response> {
  return withRouteErrors(async () => {
    const { tenant } = await requireTenant();
    const params = request.nextUrl.searchParams;
    const query = listProductsQuerySchema.parse({
      // `q` accepted as an alias for `search` (UI shorthand).
      search: params.get("search") || params.get("q") || undefined,
      active: params.get("active") || undefined,
      page: params.get("page") || undefined,
      pageSize: params.get("pageSize") || undefined,
    });
    return NextResponse.json(await listProducts(tenant.id, query));
  });
}

export async function POST(request: NextRequest): Promise<Response> {
  return withRouteErrors(async () => {
    const { tenant } = await requireTenant();
    const body = await readJsonBody(request);
    // §11.5: block creating a product beyond the plan's maxProducts (create gate).
    await requireWithinLimit(tenant.id, "maxProducts", countProducts);
    const product = await createProduct(tenant.id, body);
    return NextResponse.json(product, { status: 201 });
  });
}
