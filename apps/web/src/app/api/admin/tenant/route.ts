/**
 * GET  /api/admin/tenant  — current tenant profile (session-cookie authed).
 * PATCH /api/admin/tenant — update name / settings.currency / settings.tone /
 *                           settings.welcome_message. STRICT whitelist
 *                           (SPEC §5.4 mass-assignment rule): the zod schema
 *                           in @chaty/core/tenants rejects any other field —
 *                           credit_balance, litellm_key, agent_paused,
 *                           public_key, model overrides are unreachable here.
 */
import {
  tenantPatchSchema,
  toTenantProfile,
  updateTenantProfile,
} from "@chaty/core/tenants";
import { NextResponse } from "next/server";
import { GuardError, guardResponse, requireTenant } from "../../../../lib/guard";

export async function GET(): Promise<NextResponse> {
  try {
    const { tenant, role } = await requireTenant();
    return NextResponse.json({ tenant: toTenantProfile(tenant), role });
  } catch (error) {
    return guardResponse(error);
  }
}

export async function PATCH(request: Request): Promise<NextResponse> {
  try {
    const { tenant, role } = await requireTenant();
    if (role !== "owner") {
      throw new GuardError(
        403,
        "forbidden",
        "Only the workspace owner can change these settings.",
      );
    }

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json(
        { error: "invalid_json", message: "Request body must be JSON." },
        { status: 400 },
      );
    }

    const parsed = tenantPatchSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        {
          error: "invalid_body",
          issues: parsed.error.issues.map((issue) => ({
            path: issue.path.map(String).join("."),
            message: issue.message,
          })),
        },
        { status: 400 },
      );
    }

    const settingsKeys = Object.entries(parsed.data.settings ?? {}).filter(
      ([, value]) => value !== undefined,
    );
    if (parsed.data.name === undefined && settingsKeys.length === 0) {
      return NextResponse.json(
        {
          error: "empty_patch",
          message:
            "Provide at least one of: name, settings.currency, settings.tone, settings.welcome_message.",
        },
        { status: 400 },
      );
    }

    const updated = await updateTenantProfile(tenant.id, parsed.data);
    return NextResponse.json({ tenant: toTenantProfile(updated), role });
  } catch (error) {
    return guardResponse(error);
  }
}
