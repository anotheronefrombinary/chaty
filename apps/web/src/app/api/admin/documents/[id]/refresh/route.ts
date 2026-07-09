/**
 * POST /api/admin/documents/:id/refresh — manual re-ingest (SPEC §7.1):
 * status → pending, error cleared, ingest job re-enqueued. Unchanged chunks
 * are skipped by content hash in the pipeline, so refreshes cost near zero.
 *
 * Cross-tenant, unknown, and synthetic-catalog ids answer 404 uniformly
 * (SPEC §3 item 4).
 */
import { refreshDocument } from "@chaty/core";
import { type NextRequest, NextResponse } from "next/server";
import { requireTenant } from "../../../../../../lib/guard";
import { notFound, withRouteErrors } from "../../_lib";

interface RouteContext {
  params: Promise<{ id: string }>;
}

export async function POST(
  _request: NextRequest,
  context: RouteContext,
): Promise<Response> {
  return withRouteErrors(async () => {
    const { tenant } = await requireTenant();
    const { id } = await context.params;
    const doc = await refreshDocument(tenant.id, id);
    if (!doc) return notFound();
    return NextResponse.json(doc);
  });
}
