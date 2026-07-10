/**
 * HTTP-response helpers for the orders route handlers (SPEC §11.3 / §15.2).
 * Kept separate from `_lib.ts` (the tenant-scoped service) so the service — the
 * unit under test — has no dependency on the `@/lib/guard` path alias, which the
 * vitest runner does not resolve (only route handlers, never tests, load this).
 *
 * Error mapping layered over the guard contract (same posture as the
 * conversations/products routes):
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
 * Uniform 404 — used for missing AND foreign order ids alike. RLS makes tenant
 * B's rows read as nonexistent under tenant A's GUC, so there is no existence
 * signal to leak (SPEC §3 item 4).
 */
export function orderNotFound(): NextResponse {
  return NextResponse.json(
    { error: "not_found", message: "Order not found." },
    { status: 404 },
  );
}
