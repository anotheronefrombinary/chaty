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
import { resolveTenantForUser, type Tenant } from "@chaty/core/tenants";
import { headers } from "next/headers";
import { NextResponse } from "next/server";
import { auth } from "./auth";
import { captureServerException, tagTenantScope } from "./observability";

export class GuardError extends Error {
  constructor(
    readonly status: 401 | 403 | 404,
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
 * Verified session + RLS-verified tenant membership, or GuardError(401/403).
 * Membership discovery runs on the RLS-bound app pool under the app.user_id
 * GUC (withUser + tenant_members' SELECT-only self policy — no BYPASSRLS),
 * and each candidate is re-checked under the tenant's own RLS context inside
 * resolveTenantForUser — see @chaty/core/tenants for the discovery/verify
 * split.
 */
export async function requireTenant(): Promise<TenantContext> {
  const { user, session } = await requireSession();
  const membership = await resolveTenantForUser(user.id);
  if (!membership) {
    throw new GuardError(
      403,
      "no_tenant",
      "Your account has no workspace yet — complete onboarding first.",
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
