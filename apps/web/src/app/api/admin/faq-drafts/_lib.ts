/**
 * Shared helpers for the /api/admin/faq-drafts route handlers (SPEC §16.6 FAQ
 * flywheel). (Not a route file — Next only routes the route.ts specials.)
 *
 * Error mapping, layered over the guard contract (same shape as the documents
 * routes — each API area owns its helpers so the failure shape is uniform):
 *   GuardError     → its status/code (via guardResponse)
 *   zod ZodError   → 400 invalid_input + field issues
 *   core CoreError → validation 400 / conflict 409 / not_found 404 / config 422
 *   anything else  → opaque 500 (logged server-side by guardResponse)
 */
import { isCoreError, type CoreError } from "@chaty/core";
import { NextResponse } from "next/server";
import { z } from "zod";
import { guardResponse } from "../../../../lib/guard";

const CORE_ERROR_STATUS: Record<CoreError["code"], number> = {
  validation: 400,
  conflict: 409,
  not_found: 404,
  config: 422,
  unprocessable: 422,
};

export async function withRouteErrors(fn: () => Promise<Response>): Promise<Response> {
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
    if (isCoreError(error)) {
      return NextResponse.json(
        { error: error.code, message: error.message },
        { status: CORE_ERROR_STATUS[error.code] },
      );
    }
    return guardResponse(error);
  }
}

/** Parse the JSON body or throw a ready 400 Response. */
export async function readJsonBody(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    throw NextResponse.json(
      { error: "invalid_json", message: "Request body must be JSON." },
      { status: 400 },
    );
  }
}

/**
 * Uniform 404 — missing AND foreign ids alike. RLS makes tenant B's rows read as
 * nonexistent under tenant A's GUC, so there is no existence signal to leak
 * (SPEC §3 item 4). Also covers the dormant (pre-migration) state, where the
 * store returns null for every id.
 */
export function faqDraftNotFound(): NextResponse {
  return NextResponse.json(
    { error: "not_found", message: "FAQ draft not found." },
    { status: 404 },
  );
}
