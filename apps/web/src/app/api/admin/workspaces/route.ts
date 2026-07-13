/**
 * v1.2 multi-workspace.
 *
 * GET  → the caller's verified workspaces, each with role + active flag.
 *        `active` mirrors requireTenant's resolution exactly: the cookie if it
 *        names one of the caller's own memberships, else the first-created.
 * POST → provision an ADDITIONAL workspace (bootstrap stays first-workspace-
 *        only). Same anti-abuse gate as bootstrap (§10: per-IP cap +
 *        Turnstile), capped at MAX_WORKSPACES_PER_USER race-proof inside the
 *        provisioning transaction. On success the new workspace becomes
 *        active (cookie set on the response).
 */
import {
  createTenantForUser,
  currencySchema,
  MAX_WORKSPACES_PER_USER,
  resolveTenantsForUser,
  toTenantProfile,
  WorkspaceLimitError,
} from "@chaty/core/tenants";
import { ensureTenantKey } from "@chaty/agent/model";
import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { z } from "zod";
import {
  ACTIVE_WORKSPACE_COOKIE,
  activeWorkspaceCookieOptions,
  guardResponse,
  requireSession,
} from "../../../../lib/guard";
import { rateLimiter } from "../../../../lib/chat/rate-limit";
import { verifyTurnstile } from "../../../../lib/chat/turnstile";
import { bootstrapAntiAbuse } from "../bootstrap/_guard";

export async function GET(): Promise<NextResponse> {
  try {
    const { user } = await requireSession();
    const memberships = await resolveTenantsForUser(user.id);

    const cookieValue = (await cookies()).get(ACTIVE_WORKSPACE_COOKIE)?.value;
    const activeId =
      memberships.find((m) => m.tenant.id === cookieValue)?.tenant.id ??
      memberships[0]?.tenant.id;

    return NextResponse.json({
      workspaces: memberships.map((m) => ({
        tenant: toTenantProfile(m.tenant),
        role: m.role,
        active: m.tenant.id === activeId,
      })),
    });
  } catch (error) {
    return guardResponse(error);
  }
}

const createWorkspaceSchema = z.strictObject({
  businessName: z.string().trim().min(1).max(120),
  currency: currencySchema,
  turnstileToken: z.string().min(1).max(4096).optional(),
});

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
    const parsed = createWorkspaceSchema.safeParse(body);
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

    const blocked = await bootstrapAntiAbuse(
      request.headers,
      parsed.data.turnstileToken,
      { rateLimiter, verifyTurnstile, env: process.env },
    );
    if (blocked) return blocked;

    let tenant;
    try {
      tenant = await createTenantForUser(
        user.id,
        { name: parsed.data.businessName, currency: parsed.data.currency },
        {
          provisionKey: (tenantId) => ensureTenantKey(tenantId),
          maxWorkspaces: MAX_WORKSPACES_PER_USER,
        },
      );
    } catch (error) {
      if (error instanceof WorkspaceLimitError) {
        return NextResponse.json(
          {
            error: "workspace_limit",
            message: `This account already has the maximum of ${error.limit} workspaces.`,
            limit: error.limit,
          },
          { status: 409 },
        );
      }
      throw error;
    }

    const response = NextResponse.json(
      { tenant: toTenantProfile(tenant), role: "owner" },
      { status: 201 },
    );
    response.cookies.set(
      ACTIVE_WORKSPACE_COOKIE,
      tenant.id,
      activeWorkspaceCookieOptions(),
    );
    return response;
  } catch (error) {
    return guardResponse(error);
  }
}
