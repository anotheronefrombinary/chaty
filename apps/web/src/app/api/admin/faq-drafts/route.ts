/**
 * GET /api/admin/faq-drafts — the §16.6 FAQ-flywheel review queue.
 *
 * Lists the pending FAQ drafts the nightly flywheel job (jobs/faq-suggestion.ts)
 * generated from recurring knowledge-gap misses — "Customers asked X and your
 * docs don't answer it — write the answer?". The Overview surfaces these; the
 * owner one-click approves each into a `faq` document (PATCH [id]).
 *
 * Thin (CLAUDE.md): requireTenant → @chaty/core store (which opens withTenant
 * itself, RLS-scoped) → NextResponse.json. Dormant-safe: before the faq_drafts
 * migration lands the store returns [] cleanly.
 */
import { dbFaqDraftStore, type FaqDraft } from "@chaty/core";
import { type NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { requireTenant } from "../../../../lib/guard";
import { withRouteErrors } from "./_lib";

const querySchema = z.object({
  status: z.enum(["pending", "approved", "dismissed"]).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

export interface FaqDraftsResponse {
  items: FaqDraft[];
}

export async function GET(request: NextRequest): Promise<Response> {
  return withRouteErrors(async () => {
    const { tenant } = await requireTenant();
    const { status, limit } = querySchema.parse({
      status: request.nextUrl.searchParams.get("status") ?? undefined,
      limit: request.nextUrl.searchParams.get("limit") ?? undefined,
    });

    const items = await dbFaqDraftStore.listDrafts(tenant.id, {
      ...(status ? { status } : { status: "pending" }),
      limit,
    });
    const body: FaqDraftsResponse = { items };
    return NextResponse.json(body);
  });
}
