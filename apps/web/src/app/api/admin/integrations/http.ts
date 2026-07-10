/**
 * HTTP-response helpers for the integrations route handlers (SPEC §11.3/§14.4).
 * Separate from `_lib.ts` (the unit under test) so the service has no dependency
 * on the @/lib/guard path alias the vitest runner doesn't resolve. Same posture
 * as the orders/tags route error mapping.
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
          issues: error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
        },
        { status: 400 },
      );
    }
    return guardResponse(error);
  }
}

export function notFound(message = "Not found."): NextResponse {
  return NextResponse.json({ error: "not_found", message }, { status: 404 });
}
