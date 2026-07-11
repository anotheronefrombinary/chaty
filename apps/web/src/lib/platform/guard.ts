/**
 * Platform-owner console auth gate (SPEC §15.4 — the ONE god-mode surface).
 *
 * SECURITY-CRITICAL. This gate decides who may reach /platform and every
 * /api/platform/* route. The rule (from the brief): the session user must be
 * present in `platform_admins`; otherwise the caller must get a plain **404** —
 * never a 401/403 — so the very existence of /platform is not revealed to a
 * normal tenant user or an anonymous probe.
 *
 * Two entry points, same decision:
 *   - requirePlatformAdmin()      → for /api/platform/* route handlers. Throws
 *                                   PlatformForbiddenError on any failure;
 *                                   platformResponse() maps that to a JSON 404.
 *   - requirePlatformAdminPage()  → for /platform server components. Same check,
 *                                   but a failure calls Next's notFound(), so a
 *                                   non-admin renders the ordinary 404 page.
 *
 * The identity check itself (isPlatformAdmin) runs on the RLS-bound app pool
 * against the non-tenant `platform_admins` table — it is pre-tenant by nature
 * (there is no tenant context for a platform owner) and reads only the
 * server-side session user id, never client input.
 */
import { headers } from "next/headers";
import { NextResponse } from "next/server";
import { isPlatformAdmin } from "@chaty/db";
import { auth } from "../auth";
import { captureServerException } from "../observability";
import { createLogger, errorFields, LOG_SOURCE } from "../log";

const platformLog = createLogger(LOG_SOURCE.platform);

/**
 * The single failure signal for the whole console. Deliberately carries no
 * status of its own beyond "you are not allowed here" — every caller renders it
 * as a 404 so authenticated-but-not-admin is indistinguishable from
 * does-not-exist (no /platform existence oracle).
 */
export class PlatformForbiddenError extends Error {
  constructor(message = "Not found.") {
    super(message);
    this.name = "PlatformForbiddenError";
  }
}

type SessionData = NonNullable<Awaited<ReturnType<typeof auth.api.getSession>>>;

export interface PlatformContext {
  user: SessionData["user"];
  session: SessionData["session"];
  /** The verified platform-admin better-auth user id. */
  adminUserId: string;
}

/**
 * The authorization decision, isolated from the session transport so it is
 * directly testable against a real DB (seed a platform_admins row → allow; a
 * normal tenant user id → PlatformForbiddenError). Accepts a possibly-absent
 * user id (no session) and fails closed.
 */
export async function resolvePlatformAdmin(
  userId: string | null | undefined,
): Promise<string> {
  if (!userId || typeof userId !== "string") {
    throw new PlatformForbiddenError();
  }
  // isPlatformAdmin re-validates the id shape and returns false for anything
  // not exactly present in platform_admins — no partial/prefix matching.
  const ok = await isPlatformAdmin(userId);
  if (!ok) throw new PlatformForbiddenError();
  return userId;
}

/**
 * Verified session AND platform-admin membership, or PlatformForbiddenError.
 * Use at the top of every /api/platform/* handler. A missing session and a
 * present-but-not-admin session both throw the same error — one 404 shape.
 */
export async function requirePlatformAdmin(): Promise<PlatformContext> {
  const sessionData = await auth.api.getSession({ headers: await headers() });
  const adminUserId = await resolvePlatformAdmin(sessionData?.user.id ?? null);
  // resolvePlatformAdmin only returns on success, so sessionData is non-null.
  return {
    user: sessionData!.user,
    session: sessionData!.session,
    adminUserId,
  };
}

/**
 * Page variant: same check, but map a failure to Next's notFound() so a
 * non-admin sees the ordinary 404 page (no /platform layout, no console chrome,
 * no existence signal). notFound() throws NEXT_HTTP_ERROR_FALLBACK and MUST
 * propagate, so it is called outside/after the guard's own error is caught.
 */
export async function requirePlatformAdminPage(): Promise<PlatformContext> {
  try {
    return await requirePlatformAdmin();
  } catch (error) {
    if (error instanceof PlatformForbiddenError) {
      // Imported lazily so this module stays usable from route handlers (which
      // must NOT pull in next/navigation's page-only control flow).
      const { notFound } = await import("next/navigation");
      notFound();
    }
    throw error;
  }
  // Unreachable: notFound() throws. Satisfies the non-void return type.
  throw new PlatformForbiddenError();
}

/**
 * Map an error thrown inside a /api/platform/* handler to a JSON response.
 * PlatformForbiddenError → 404 (the console does not exist, as far as the
 * caller is concerned). Anything else → opaque 500, details to the server log
 * only. Mirrors the tenant guardResponse contract so the two API areas behave
 * consistently.
 */
export function platformResponse(error: unknown): NextResponse {
  if (error instanceof PlatformForbiddenError) {
    return NextResponse.json(
      { error: "not_found", message: "Not found." },
      { status: 404 },
    );
  }
  // The owner console's own 5xx: guard swallows the throw into a JSON body, so
  // Next's onRequestError never sees it — route it to Sentry explicitly (§14.5).
  platformLog.error("route_error", errorFields(error));
  captureServerException(error, { tags: { source: "platform_console" } });
  return NextResponse.json(
    { error: "internal_error", message: "Something went wrong." },
    { status: 500 },
  );
}
