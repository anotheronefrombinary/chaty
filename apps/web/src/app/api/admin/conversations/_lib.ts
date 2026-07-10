/**
 * Shared helpers for the /api/admin/conversations route handlers (SPEC §15.2).
 * (Not a route file — Next only routes the route.ts specials.)
 *
 * Error mapping layered over the guard contract (same posture as the products /
 * documents routes — each API area owns its helpers so the failure shape is
 * uniform):
 *   thrown Response        → passed through (a ready 4xx from a helper)
 *   GuardError             → its status/code (via guardResponse)
 *   zod ZodError           → 400 invalid_input + field issues
 *   anything else          → opaque 500 (logged server-side by guardResponse)
 *
 * Every read below runs inside withTenant (iron rule 2); RLS scopes each row to
 * the caller's tenant by construction, so a foreign id is indistinguishable
 * from a missing one — both surface as the uniform 404 (SPEC §3 item 4).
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
 * Uniform 404 — used for missing AND foreign conversation ids alike. RLS makes
 * tenant B's rows read as nonexistent under tenant A's GUC, so there is no
 * existence signal to leak (SPEC §3 item 4).
 */
export function conversationNotFound(): NextResponse {
  return NextResponse.json(
    { error: "not_found", message: "Conversation not found." },
    { status: 404 },
  );
}

/** The client-facing conversation statuses (SPEC §15.2). */
export const CONVERSATION_STATUSES = [
  "ai",
  "human",
  "handoff",
  "closed",
] as const;
export type ConversationStatus = (typeof CONVERSATION_STATUSES)[number];

/**
 * Normalize a stored/computed timestamp (Date from the driver, or an ISO string
 * over a re-hydrated row) to an ISO string. Null-safe.
 */
export function toIso(value: string | Date | null | undefined): string | null {
  if (value == null) return null;
  return value instanceof Date ? value.toISOString() : String(value);
}
