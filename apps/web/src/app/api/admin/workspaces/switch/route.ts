/**
 * POST /api/admin/workspaces/switch — select the active workspace.
 * Membership is verified under the target tenant's RLS context BEFORE the
 * cookie is set; a foreign or unknown tenant id is a 404, indistinguishable
 * from nonexistent (isolation convention). The cookie is only ever written
 * here and by workspace creation — never from unverified input.
 */
import {
  resolveMembershipForUser,
  toTenantProfile,
} from "@chaty/core/tenants";
import { NextResponse } from "next/server";
import { z } from "zod";
import {
  ACTIVE_WORKSPACE_COOKIE,
  activeWorkspaceCookieOptions,
  GuardError,
  guardResponse,
  requireSession,
} from "../../../../../lib/guard";

const switchSchema = z.strictObject({ tenantId: z.uuid() });

export async function POST(request: Request): Promise<NextResponse> {
  try {
    const { user } = await requireSession();

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json(
        { error: "invalid_json", message: "Request body must be JSON." },
        { status: 400 },
      );
    }
    const parsed = switchSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: "invalid_body", message: "tenantId must be a UUID." },
        { status: 400 },
      );
    }

    const membership = await resolveMembershipForUser(
      user.id,
      parsed.data.tenantId,
    );
    if (!membership) {
      throw new GuardError(404, "not_found", "No such workspace.");
    }

    const response = NextResponse.json({
      tenant: toTenantProfile(membership.tenant),
      role: membership.role,
    });
    response.cookies.set(
      ACTIVE_WORKSPACE_COOKIE,
      membership.tenant.id,
      activeWorkspaceCookieOptions(),
    );
    return response;
  } catch (error) {
    return guardResponse(error);
  }
}
