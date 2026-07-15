/**
 * GET /api/admin/uploads/config — §6 side-effect-free gate probe. Reports
 * whether catalog image uploads are configured (UPLOADS_S3_*). NO rate-limit
 * consumption, NO body — Plan B probes this on editor mount instead of firing an
 * empty POST that would burn the per-tenant catalog-upload quota on page views.
 */
import { NextResponse } from "next/server";
import { requireTenant } from "../../../../../lib/guard";
import { resolveUploadsConfig } from "../../../../../lib/uploads";
import { withRouteErrors } from "../../products/_lib";

export async function GET(): Promise<Response> {
  return withRouteErrors(async () => {
    await requireTenant();
    return NextResponse.json({ productImages: resolveUploadsConfig(process.env) !== null });
  });
}
