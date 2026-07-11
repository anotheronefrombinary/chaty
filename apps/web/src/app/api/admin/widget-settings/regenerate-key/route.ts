/**
 * POST /api/admin/widget-settings/regenerate-key — rotate the tenant's widget
 * public_key (SPEC §15.2 Settings danger action). Owner-only. Returns the fresh
 * tenant profile + the new embed install block so the UI can show the updated
 * key and snippet without a second call.
 *
 * DANGER: this invalidates every already-installed embed (they carry the old
 * data-key). The confirm dialog in the Settings UI spells that out; the server
 * just gates on the owner role and rotates.
 */
import { toTenantProfile } from "@chaty/core/tenants";
import { NextResponse } from "next/server";
import { GuardError, guardResponse, requireTenant } from "@/lib/guard";
import { buildEmbedInfo } from "@/lib/widget";
import { regenerateTenantPublicKey } from "./_lib";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(): Promise<Response> {
  try {
    const { tenant, role } = await requireTenant();
    if (role !== "owner") {
      throw new GuardError(
        403,
        "forbidden",
        "Only the workspace owner can regenerate the widget key.",
      );
    }
    const updated = await regenerateTenantPublicKey(tenant.id);
    return NextResponse.json({
      tenant: toTenantProfile(updated),
      embed: buildEmbedInfo(updated.publicKey),
    });
  } catch (error) {
    return guardResponse(error);
  }
}
