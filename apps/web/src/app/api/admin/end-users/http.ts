/**
 * HTTP-response helpers for the admin end-users routes (SPEC §14.6 data-subject
 * erasure + export). Same posture as the orders/conversations routes: the
 * tenant-scoped work lives in @chaty/core/pii (the unit under test), and these
 * route handlers stay thin over it.
 *
 * Error mapping layered over the guard contract:
 *   thrown Response  → passed through (a ready 4xx from a helper)
 *   GuardError       → its status/code (via guardResponse)
 *   zod ZodError     → 400 invalid_input + field issues
 *   anything else    → opaque 500 (logged server-side by guardResponse)
 */
import { NextResponse } from "next/server";
import { z } from "zod";
import { guardResponse } from "@/lib/guard";

export async function withRouteErrors(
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
          issues: error.issues.map((issue) => ({
            path: issue.path.join("."),
            message: issue.message,
          })),
        },
        { status: 400 },
      );
    }
    return guardResponse(error);
  }
}

/**
 * Uniform 404 — used for missing AND foreign end-user ids alike. RLS makes
 * tenant B's rows read as nonexistent under tenant A's GUC, so there is no
 * existence signal to leak (SPEC §3 item 4).
 */
export function endUserNotFound(): NextResponse {
  return NextResponse.json(
    { error: "not_found", message: "End user not found." },
    { status: 404 },
  );
}
