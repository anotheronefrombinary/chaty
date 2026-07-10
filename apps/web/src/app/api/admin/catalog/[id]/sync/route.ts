/**
 * POST /api/admin/catalog/:id/sync — "Sync now" (SPEC §11.2). Enqueues one
 * manual full mark-and-sweep sync for this connection on the `sync` queue; the
 * worker runs it through the SAME createProduct/updateProduct service as every
 * other write. Ownership is verified first, so a foreign/missing id is a uniform
 * 404 and a tenant can only sync its own store.
 */
import { NextResponse } from "next/server";
import { requireTenant } from "@/lib/guard";
import { enqueueCatalogSync } from "../../_lib";
import { notFound, withRouteErrors } from "../../http";

export async function POST(
  _request: Request,
  ctx: { params: Promise<{ id: string }> },
): Promise<Response> {
  return withRouteErrors(async () => {
    const { tenant } = await requireTenant();
    const { id } = await ctx.params;
    const result = await enqueueCatalogSync(tenant.id, id);
    if (!result.ok) return notFound("Catalog connection not found.");
    return NextResponse.json(
      { ok: true, enqueued: true, jobId: result.jobId, platform: result.platform },
      { status: 202 },
    );
  });
}
