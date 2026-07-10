/**
 * POST /api/platform/impersonation/stop — end the current impersonation
 * (SPEC §14.5). Stamps ended_at on the open audit row and clears the cookie, so
 * the banner disappears and the deep views lock again. Idempotent: with no/stale
 * cookie it still succeeds and clears any residual cookie.
 */
import { type NextRequest, NextResponse } from "next/server";
import { requirePlatformAdmin } from "@/lib/platform/guard";
import {
  decodeImpersonationCookie,
  IMPERSONATION_COOKIE,
  stopImpersonation,
} from "@/lib/platform/impersonation";
import { useSecureCookies, withPlatformRoute } from "../../_lib";

export async function POST(request: NextRequest): Promise<Response> {
  return withPlatformRoute(async () => {
    const ctx = await requirePlatformAdmin();
    const raw = request.cookies.get(IMPERSONATION_COOKIE)?.value;
    const claims = decodeImpersonationCookie(raw);
    // Only the admin who opened it may close their own session's row.
    if (claims && claims.adminUserId === ctx.adminUserId) {
      await stopImpersonation(ctx.adminUserId, claims.impersonationId, claims.tenantId);
    }
    const res = NextResponse.json({ ok: true });
    res.cookies.set(IMPERSONATION_COOKIE, "", {
      httpOnly: true,
      sameSite: "lax",
      secure: useSecureCookies(),
      path: "/",
      maxAge: 0,
    });
    return res;
  });
}
