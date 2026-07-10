/**
 * GET /api/admin/handoffs  (SPEC §15.2 Overview — "recent handoffs")
 * Query: { limit? }  →  { items[] }
 *
 * A read-only recent-handoffs feed for the Overview dashboard. The full
 * Conversations inbox (take over / hand back, transcripts) is a later track;
 * this is the minimal read the home dashboard needs. Plain tenant read:
 * requireTenant → withTenant (RLS scopes every row to the caller) → respond.
 */
import { drizzleOperators } from "@chaty/core";
import { withTenant } from "@chaty/db";
import { type NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { requireTenant } from "@/lib/guard";
import { withBillingRouteErrors } from "../billing/_lib";

const handoffsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(20).default(5),
});

export interface HandoffRow {
  id: string;
  conversationId: string;
  reason: string | null;
  contactEmail: string | null;
  contactPhone: string | null;
  notified: boolean;
  createdAt: string;
}

export async function GET(request: NextRequest): Promise<Response> {
  return withBillingRouteErrors(async () => {
    const { tenant } = await requireTenant();
    const { limit } = handoffsQuerySchema.parse({
      limit: request.nextUrl.searchParams.get("limit") ?? undefined,
    });
    const { sql } = drizzleOperators();

    const items = await withTenant(tenant.id, async (tx) => {
      const res = await tx.execute(sql`
        select id, conversation_id, reason, contact_email, contact_phone,
               notified_at, created_at
          from handoffs
         where tenant_id = ${tenant.id}
         order by created_at desc
         limit ${limit}`);
      return (
        res.rows as Array<{
          id: string;
          conversation_id: string;
          reason: string | null;
          contact_email: string | null;
          contact_phone: string | null;
          notified_at: string | Date | null;
          created_at: string | Date;
        }>
      ).map<HandoffRow>((r) => ({
        id: r.id,
        conversationId: r.conversation_id,
        reason: r.reason,
        contactEmail: r.contact_email,
        contactPhone: r.contact_phone,
        notified: r.notified_at != null,
        createdAt:
          r.created_at instanceof Date
            ? r.created_at.toISOString()
            : String(r.created_at),
      }));
    });

    return NextResponse.json({ items });
  });
}
