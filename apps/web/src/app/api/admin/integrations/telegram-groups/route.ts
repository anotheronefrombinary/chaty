/**
 * GET /api/admin/integrations/telegram-groups — list this tenant's captured
 * Telegram supergroups (pool-first) as client-safe DTOs (SPEC §11.1 group-inbox
 * extension). Rows carry no secrets; the tenant_id + internal timestamps are
 * projected away by the DTO.
 *
 * Thin per CLAUDE.md: requireTenant() → tenant-scoped core service → JSON.
 */
import { NextResponse } from "next/server";
import { requireTenant } from "@/lib/guard";
import { listTelegramGroupDtos } from "./_lib";
import { withRouteErrors } from "./http";

export async function GET(): Promise<Response> {
  return withRouteErrors(async () => {
    const { tenant } = await requireTenant();
    const groups = await listTelegramGroupDtos(tenant.id);
    return NextResponse.json({ groups });
  });
}
