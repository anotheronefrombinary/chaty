/**
 * GET /api/admin/integrations — the Integrations panel status (SPEC §15.2):
 * platform-bot config + this tenant's notification_routes, the Google Sheets
 * service-account email to share with, and which channels are linked.
 *
 * Thin per CLAUDE.md: requireTenant() → tenant-scoped service → JSON.
 */
import { NextResponse } from "next/server";
import { requireTenant } from "@/lib/guard";
import { getIntegrationsStatus } from "./_lib";
import { withRouteErrors } from "./http";

export async function GET(): Promise<Response> {
  return withRouteErrors(async () => {
    const { tenant } = await requireTenant();
    const status = await getIntegrationsStatus(tenant.id);
    return NextResponse.json(status);
  });
}
