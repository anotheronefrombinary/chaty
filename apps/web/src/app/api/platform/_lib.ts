/**
 * Shared helpers for /api/platform/* route handlers (SPEC §15.4).
 *
 * Every platform route is gated by requirePlatformAdmin() (guard.ts). Its
 * failure — no session OR authenticated-but-not-admin — is a PlatformForbiddenError
 * that this wrapper renders as a plain 404 via platformResponse, so the console
 * never leaks its existence. Zod boundary errors → 400; anything else → 500.
 */
import { NextResponse } from "next/server";
import { z } from "zod";
import { platformResponse } from "@/lib/platform/guard";

export async function withPlatformRoute(
  fn: () => Promise<Response>,
): Promise<Response> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof Response) return error;
    if (error instanceof z.ZodError) {
      return NextResponse.json(
        {
          error: "invalid_input",
          message: "Validation failed.",
          issues: error.issues.map((i) => ({
            path: i.path.join("."),
            message: i.message,
          })),
        },
        { status: 400 },
      );
    }
    return platformResponse(error);
  }
}

/** Secure flag for console cookies — on wherever we serve https (prod). */
export function useSecureCookies(): boolean {
  return process.env.NODE_ENV === "production";
}
