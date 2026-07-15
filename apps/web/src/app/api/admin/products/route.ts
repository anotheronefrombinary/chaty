/**
 * GET  /api/admin/products — list (query: search|q, active, page, pageSize)
 * POST /api/admin/products — create (body: CreateProductInput)
 *
 * Thin per CLAUDE.md: requireTenant() → zod parse (inside the core service)
 * → core service (which opens withTenant itself) → NextResponse.json.
 */
import {
  countProducts,
  createProduct,
  listProducts,
  listProductsQuerySchema,
  resolveCategoryFilter,
} from "@chaty/core";
import { type NextRequest, NextResponse } from "next/server";
import { requireTenant } from "../../../../lib/guard";
import { requireWithinLimit } from "../../../../lib/entitlements";
import { readJsonBody, withRouteErrors } from "./_lib";

export async function GET(request: NextRequest): Promise<Response> {
  return withRouteErrors(async () => {
    const { tenant } = await requireTenant();
    const params = request.nextUrl.searchParams;
    // §4/§6: categoryId accepts a uuid OR a name/path — resolved to the SAME
    // descendant-expanded id set the agent filter uses. An unmatched filter
    // resolves to [] here; we omit the key so it doesn't force an empty result
    // via the id path (matching the agent's legacy-ilike fallback semantics).
    const categoryIdParam = params.get("categoryId") || undefined;
    const categoryIds =
      categoryIdParam !== undefined
        ? await resolveCategoryFilter(tenant.id, categoryIdParam)
        : undefined;
    const query = listProductsQuerySchema.parse({
      // `q` accepted as an alias for `search` (UI shorthand).
      search: params.get("search") || params.get("q") || undefined,
      active: params.get("active") || undefined,
      status: params.get("status") || undefined,
      ...(categoryIds !== undefined && categoryIds.length > 0 ? { categoryIds } : {}),
      brandId: params.get("brandId") || undefined,
      tagId: params.get("tagId") || undefined,
      source: params.get("source") || undefined,
      // §7 stock: pass `in_stock|out_of_stock` straight through; keep the
      // inStockOnly alias for older clients.
      stock: params.get("stock") || undefined,
      inStockOnly: params.get("inStockOnly") || undefined,
      sort: params.get("sort") || undefined,
      dir: params.get("dir") || undefined, // canonical sort-direction param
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
