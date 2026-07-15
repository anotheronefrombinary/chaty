/**
 * HTTP-response helpers for the Telegram group-pool route handlers
 * (SPEC §11.1 group-inbox extension / §15.2 Integrations). Separate from
 * `_lib.ts` (the unit under test) so the service never imports the `@/lib/guard`
 * path alias the vitest runner doesn't resolve — same posture as the sibling
 * integrations / business-facts route error mapping:
 *
 *   GuardError    → its status/code (via guardResponse) — incl. the 409
 *                   `telegram_not_connected` precondition
 *   zod ZodError  → 400 invalid_input + field issues
 *   CoreError     → validation 400 / conflict 409 / not_found 404 / config 422
 *                   (setPool raises `validation` for a foreign group id)
 *   anything else → opaque 500 (logged server-side by guardResponse)
 */
import { isCoreError, type CoreError } from "@chaty/core";
import { NextResponse } from "next/server";
import { z } from "zod";
import { guardResponse } from "../../../../../lib/guard";

const CORE_ERROR_STATUS: Record<CoreError["code"], number> = {
  validation: 400,
  conflict: 409,
  not_found: 404,
  config: 422,
  unprocessable: 422,
};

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
