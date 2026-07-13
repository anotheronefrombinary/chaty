/**
 * Session/tenant guards for admin API routes and server components.
 *
 * Contract (SPEC §6 + §13/§14 semantics): every /api/admin/* route starts with
 *
 *   const { user, tenant, role } = await requireTenant();
 *   // ...then ALL tenant-data access goes through withTenant(tenant.id, …)
 *
 * and maps guard failures with guardResponse(error):
 *   - no/invalid session cookie      → 401 unauthenticated
 *   - session but no tenant yet      → 403 no_tenant (UI: go to onboarding)
 *   - foreign/unknown resource       → routes throw GuardError(404, …); RLS
 *     already guarantees foreign rows read as nonexistent, so "not yours" and
 *     "does not exist" are indistinguishable — by design.
 */
import {
  resolveMembershipForUser,
  resolveTenantForUser,
  type Tenant,
} from "@chaty/core/tenants";
import { cookies, headers } from "next/headers";
import { NextResponse } from "next/server";
import { auth } from "./auth";
import { captureServerException, tagTenantScope } from "./observability";

export class GuardError extends Error {
  constructor(
    readonly status: 401 | 403 | 404 | 409,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "GuardError";
  }
}

type SessionData = NonNullable<Awaited<ReturnType<typeof auth.api.getSession>>>;

/** Verified session or GuardError(401). */
export async function requireSession(): Promise<SessionData> {
  const sessionData = await auth.api.getSession({
    headers: await headers(),
  });
  if (!sessionData) {
    throw new GuardError(401, "unauthenticated", "Sign in to continue.");
  }
  return sessionData;
}

export interface TenantContext {
  user: SessionData["user"];
  session: SessionData["session"];
  tenant: Tenant;
  role: string;
}

/**
 * v1.2 multi-workspace: the active workspace is an HttpOnly cookie holding a
 * tenant id. The cookie is a HINT, not an authority — requireTenant honors it
 * only after resolveMembershipForUser re-verifies it against the session
 * user's own memberships under that tenant's RLS context. A forged, stale, or
 * foreign value silently falls back to the first membership (fail-closed; a
 * foreign tenant reads as nonexistent, per the isolation convention).
 * HttpOnly because nothing client-side needs to read it; unsigned because the
 * server-side membership check is the integrity guarantee.
 */
export const ACTIVE_WORKSPACE_COOKIE = "chaty_active_ws";

/**
 * Optional client echo of the workspace the UI believes is active. The cookie
 * is ambient across tabs, so a tab still rendering workspace A can otherwise
 * compose a write that lands in workspace B after another tab switched. A
 * request carrying this header 409s when it disagrees with the resolved
 * tenant; absent header = legacy behavior. Both values are the user's OWN
 * workspaces either way — this is misdirection protection, not isolation.
 */
export const WORKSPACE_ASSERT_HEADER = "x-chaty-workspace";

export function activeWorkspaceCookieOptions() {
  return {
    httpOnly: true as const,
    sameSite: "lax" as const,
    secure: process.env.NODE_ENV === "production",
    path: "/" as const,
    maxAge: 60 * 60 * 24 * 365,
  };
}

/**
 * Verified session + RLS-verified tenant membership, or GuardError(401/403).
 * Membership discovery runs on the RLS-bound app pool under the app.user_id
 * GUC (withUser + tenant_members' SELECT-only self policy — no BYPASSRLS),
 * and each candidate is re-checked under the tenant's own RLS context inside
 * resolveTenantForUser — see @chaty/core/tenants for the discovery/verify
 * split.
 */
export async function requireTenant(): Promise<TenantContext> {
  const { user, session } = await requireSession();

  let membership = null;
  const active = (await cookies()).get(ACTIVE_WORKSPACE_COOKIE)?.value;
  if (active) {
    membership = await resolveMembershipForUser(user.id, active);
  }
  membership ??= await resolveTenantForUser(user.id);

  if (!membership) {
    throw new GuardError(
      403,
      "no_tenant",
      "Your account has no workspace yet — complete onboarding first.",
    );
  }

  // Stale-tab misdirection belt: if the client asserts which workspace it was
  // composed against and it disagrees with the resolution, refuse rather than
  // write into the wrong (own) workspace. Absent header → legacy behavior.
  const asserted = (await headers()).get(WORKSPACE_ASSERT_HEADER);
  if (asserted && asserted !== membership.tenant.id) {
    throw new GuardError(
      409,
      "workspace_changed",
      "The active workspace changed in another tab — reload and retry.",
    );
  }

  // Tag this request's Sentry scope so any exception captured downstream in the
  // same request carries the tenant id (§14.5). Zero-cost no-op when Sentry is
  // off (returns before loading the SDK).
  await tagTenantScope(membership.tenant.id);
  return { user, session, tenant: membership.tenant, role: membership.role };
}

/**
 * Map an error caught in a route handler to a JSON response.
 * GuardErrors keep their status/code; anything else becomes an opaque 500
 * (details go to the server log, never the client).
 */
export function guardResponse(error: unknown): NextResponse {
  if (error instanceof GuardError) {
    return NextResponse.json(
      { error: error.code, message: error.message },
      { status: error.status },
    );
  }
  console.error("admin route error:", error);
  // Report the caught 5xx to Sentry (§14.5): withRouteErrors/guardResponse
  // swallow the throw into a JSON body, so Next's onRequestError never sees it.
  // tenant_id is already on the request scope (requireTenant). No-op when off.
  captureServerException(error);
  return NextResponse.json(
    { error: "internal_error", message: "Something went wrong." },
    { status: 500 },
  );
}
