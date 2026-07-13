/**
 * POST /api/admin/integrations/telegram-groups/detect — re-read each captured
 * group's live state (is_forum / bot admin / manage-topics) from Telegram and
 * return the refreshed list (SPEC §11.1 group-inbox extension).
 *
 * Precondition: the tenant must have connected its bot. With no active telegram
 * connection the bot client can't be resolved → 409 { error:
 * "telegram_not_connected" } (surfaced by the _lib GuardError).
 *
 * Thin per CLAUDE.md: requireTenant() → tenant-scoped core service → JSON.
 */
import { NextResponse } from "next/server";
import { requireTenant } from "@/lib/guard";
import { detectTelegramGroups } from "../_lib";
import { withRouteErrors } from "../http";

export async function POST(): Promise<Response> {
  return withRouteErrors(async () => {
    const { tenant } = await requireTenant();
    const groups = await detectTelegramGroups(tenant.id);
    return NextResponse.json({ groups });
  });
}
