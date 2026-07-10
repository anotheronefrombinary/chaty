/**
 * POST /api/platform/tenants/:id/impersonate — open an AUDITED, tenant-scoped
 * impersonation session (SPEC §14.5 / §15.4).
 *
 * Writes an admin_impersonations row (the tamper record) and sets a signed,
 * httpOnly, tenant-bound cookie. NEVER a silent god-session: the console shows a
 * persistent banner while the cookie is live, and the deep tenant views re-check
 * the open audit row on every render. Body: { reason?: string }.
 *
 * Gated by requirePlatformAdmin — a non-admin gets a 404 (no existence signal).
 */
import { type NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { requirePlatformAdmin, PlatformForbiddenError } from "@/lib/platform/guard";
import {
  encodeImpersonationCookie,
  IMPERSONATION_COOKIE,
  startImpersonation,
} from "@/lib/platform/impersonation";
import { useSecureCookies, withPlatformRoute } from "../../../_lib";

/** Bound the cookie's life; the DB audit row is authoritative regardless. */
const IMPERSONATION_MAX_AGE_SEC = 2 * 60 * 60;

const uuidSchema = z.uuid();
const bodySchema = z.object({
  reason: z.string().trim().max(500).optional(),
});

interface RouteContext {
  params: Promise<{ id: string }>;
}

export async function POST(
  request: NextRequest,
  context: RouteContext,
): Promise<Response> {
  return withPlatformRoute(async () => {
    const ctx = await requirePlatformAdmin();
    const { id } = await context.params;
    if (!uuidSchema.safeParse(id).success) {
      // Unknown/invalid tenant id → the same 404 posture as a foreign resource.
      throw new PlatformForbiddenError();
    }
    const raw = await request.json().catch(() => ({}));
    const { reason } = bodySchema.parse(raw ?? {});

    const started = await startImpersonation(ctx.adminUserId, id, reason ?? null);
    if (!started) {
      // Tenant does not exist — 404 (indistinguishable from "not allowed").
      throw new PlatformForbiddenError();
    }

    const token = encodeImpersonationCookie({
      impersonationId: started.impersonationId,
      tenantId: started.tenantId,
      adminUserId: ctx.adminUserId,
      startedAt: started.startedAt,
    });

    const res = NextResponse.json({
      ok: true,
      tenantId: started.tenantId,
      impersonationId: started.impersonationId,
      startedAt: started.startedAt,
    });
    res.cookies.set(IMPERSONATION_COOKIE, token, {
      httpOnly: true,
      sameSite: "lax",
      secure: useSecureCookies(),
      path: "/",
      maxAge: IMPERSONATION_MAX_AGE_SEC,
    });
    return res;
  });
}
