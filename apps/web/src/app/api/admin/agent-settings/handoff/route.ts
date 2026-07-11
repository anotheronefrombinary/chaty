/**
 * GET /api/admin/agent-settings/handoff — the tenant's "when to hand off"
 *     guidance (SPEC §15.2 Agent settings — "handoff rules").
 * PUT /api/admin/agent-settings/handoff — save it (owner-only). Body: { guidance }.
 *
 * Contact targets (email/telegram) are the notification_routes surface managed by
 * /api/admin/integrations/routes; this route owns only the guidance string. It is
 * persisted to tenants.settings.handoff_guidance for the agent layer to fold into
 * the §16 handoff guidance (the write path is the deliverable here; the
 * prompt-consumption side is the agent package's concern).
 */
import { toTenantProfile } from "@chaty/core/tenants";
import { NextResponse } from "next/server";
import { GuardError, guardResponse, requireTenant } from "@/lib/guard";
import { handoffPatchSchema, readHandoffGuidance, writeHandoffGuidance } from "./_lib";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(): Promise<Response> {
  try {
    const { tenant } = await requireTenant();
    const settings = (tenant.settings ?? {}) as Record<string, unknown>;
    return NextResponse.json({ guidance: readHandoffGuidance(settings) });
  } catch (error) {
    return guardResponse(error);
  }
}

export async function PUT(request: Request): Promise<Response> {
  try {
    const { tenant, role } = await requireTenant();
    if (role !== "owner") {
      throw new GuardError(
        403,
        "forbidden",
        "Only the workspace owner can change handoff rules.",
      );
    }

    let raw: unknown;
    try {
      raw = await request.json();
    } catch {
      return NextResponse.json(
        { error: "invalid_json", message: "Request body must be JSON." },
        { status: 400 },
      );
    }

    const parsed = handoffPatchSchema.safeParse(raw);
    if (!parsed.success) {
      return NextResponse.json(
        {
          error: "invalid_body",
          message: "Validation failed.",
          issues: parsed.error.issues.map((issue) => ({
            path: issue.path.map(String).join("."),
            message: issue.message,
          })),
        },
        { status: 400 },
      );
    }

    const updated = await writeHandoffGuidance(tenant.id, parsed.data.guidance);
    return NextResponse.json({ tenant: toTenantProfile(updated), role });
  } catch (error) {
    return guardResponse(error);
  }
}
