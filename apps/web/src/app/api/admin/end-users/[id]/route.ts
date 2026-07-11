/**
 * DELETE /api/admin/end-users/:id — SPEC §14.6 data-subject erasure (GDPR
 * "right to be forgotten"). Owner-gated. Scrubs the person's orders' PII FIRST
 * (name/phone/email/address/comment emptied, totals kept for accounting), then
 * hard-deletes the end_user — cascading their conversations, messages, handoffs,
 * tags and memory summary. The scrub-then-delete ORDER is load-bearing: both
 * order FKs to the person are ON DELETE SET NULL, so a delete-first would strand
 * the PII (@chaty/core eraseEndUser owns the ordering).
 *
 * Cross-tenant / unknown ids answer 404 uniformly — RLS makes a foreign row read
 * as nonexistent under the caller's GUC (SPEC §3 item 4).
 */
import { eraseEndUser } from "@chaty/core";
import { type NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { GuardError, requireTenant } from "@/lib/guard";
import { endUserNotFound, withRouteErrors } from "../http";

const uuidSchema = z.uuid();

interface RouteContext {
  params: Promise<{ id: string }>;
}

export async function DELETE(
  _request: NextRequest,
  context: RouteContext,
): Promise<Response> {
  return withRouteErrors(async () => {
    const { tenant, role } = await requireTenant();
    // Erasure is destructive and compliance-sensitive — owner only.
    if (role !== "owner") {
      throw new GuardError(
        403,
        "forbidden",
        "Only the workspace owner can erase an end user.",
      );
    }
    const { id } = await context.params;
    // Validate the id shape BEFORE querying — a non-uuid errors in PG.
    if (!uuidSchema.safeParse(id).success) return endUserNotFound();

    const erased = await eraseEndUser(tenant.id, id);
    if (!erased) return endUserNotFound();

    return NextResponse.json({ ok: true, erased });
  });
}
