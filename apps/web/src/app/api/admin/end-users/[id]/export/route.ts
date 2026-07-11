/**
 * GET /api/admin/end-users/:id/export — SPEC §14.6 data-subject ACCESS request.
 * Returns a complete JSON copy of everything chaty holds about the person:
 * profile, tags, every conversation (with its messages / handoffs / tags), and
 * every order. Served as an attachment so the Client can hand it to the data
 * subject directly.
 *
 * Requires an authenticated tenant member (any role) — this is a read of PII the
 * inbox/orders surfaces already expose to members; the destructive erasure on
 * the sibling DELETE is the owner-only action. Cross-tenant / unknown ids answer
 * 404 uniformly (RLS makes a foreign row read as nonexistent — SPEC §3 item 4).
 */
import { exportEndUser } from "@chaty/core";
import { type NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { requireTenant } from "@/lib/guard";
import { endUserNotFound, withRouteErrors } from "../../http";

const uuidSchema = z.uuid();

interface RouteContext {
  params: Promise<{ id: string }>;
}

export async function GET(
  _request: NextRequest,
  context: RouteContext,
): Promise<Response> {
  return withRouteErrors(async () => {
    const { tenant } = await requireTenant();
    const { id } = await context.params;
    if (!uuidSchema.safeParse(id).success) return endUserNotFound();

    const data = await exportEndUser(tenant.id, id);
    if (!data) return endUserNotFound();

    return NextResponse.json(data, {
      headers: {
        "Content-Disposition": `attachment; filename="end-user-${id}.json"`,
      },
    });
  });
}
