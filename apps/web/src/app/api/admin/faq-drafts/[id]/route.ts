/**
 * PATCH /api/admin/faq-drafts/:id — act on a §16.6 FAQ draft.
 *
 *   { action: "dismiss" }                    → mark the draft dismissed (hidden).
 *   { action: "approve", answer, title? }    → the owner writes the answer; we
 *       create a real `faq` document (createDocument → ingest, SPEC §7.1) and
 *       mark the draft approved, linking the resulting document. This is the
 *       flywheel's payoff: the agent learns the answer the OWNER provided
 *       (never the model) and the gap closes.
 *
 * Thin (CLAUDE.md): requireTenant → @chaty/core store + createDocument (each
 * opens withTenant itself, RLS-scoped) → NextResponse.json. A missing/foreign id
 * (incl. the dormant pre-migration state) is the uniform 404.
 */
import { createDocument, dbFaqDraftStore, type FaqDraft } from "@chaty/core";
import { type NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { requireTenant } from "../../../../../lib/guard";
import { faqDraftNotFound, readJsonBody, withRouteErrors } from "../_lib";

interface RouteContext {
  params: Promise<{ id: string }>;
}

// createDocument re-validates (title ≤300, content ≤500k, non-blank); these
// caps mirror it so the owner gets a clear 400 here first.
const patchSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("dismiss") }),
  z.strictObject({
    action: z.literal("approve"),
    title: z.string().trim().min(1).max(300).optional(),
    answer: z.string().trim().min(1).max(500_000),
  }),
]);

export interface FaqDraftActionResponse {
  draft: FaqDraft;
  /** Present on approve: the created faq document. */
  document?: { id: string };
}

export async function PATCH(request: NextRequest, context: RouteContext): Promise<Response> {
  return withRouteErrors(async () => {
    const { tenant } = await requireTenant();
    const { id } = await context.params;
    const body = patchSchema.parse(await readJsonBody(request));

    if (body.action === "dismiss") {
      const updated = await dbFaqDraftStore.setStatus(tenant.id, id, "dismissed");
      if (!updated) return faqDraftNotFound();
      const res: FaqDraftActionResponse = { draft: updated };
      return NextResponse.json(res);
    }

    // approve → CLAIM the draft atomically FIRST (status-gated pending→approved).
    // A double-click / retry can only ever create ONE faq document because only
    // the caller that wins this atomic claim proceeds to createDocument; a loser
    // (draft already approved/dismissed, or gone) short-circuits below with no
    // new document.
    const claimed = await dbFaqDraftStore.claimForApproval(tenant.id, id);
    if (!claimed) {
      // Not pending. Either it was already actioned (return its current state,
      // idempotently, with the existing linked document if any) or it is
      // missing/foreign → uniform 404.
      const current = await dbFaqDraftStore.getDraft(tenant.id, id);
      if (!current) return faqDraftNotFound();
      const res: FaqDraftActionResponse = current.approvedDocumentId
        ? { draft: current, document: { id: current.approvedDocumentId } }
        : { draft: current };
      return NextResponse.json(res);
    }

    // The owner's answer becomes a real faq document, then the (already-claimed)
    // draft is linked to it. createDocument opens its own withTenant and enqueues
    // ingest (SPEC §7.1). If it throws, release the claim back to pending so the
    // owner can retry — no document was created.
    const title = (body.title ?? claimed.questionDisplay).slice(0, 300);
    let doc: { id: string };
    try {
      doc = await createDocument(tenant.id, {
        type: "faq",
        title,
        content: body.answer,
      });
    } catch (err) {
      await dbFaqDraftStore.setStatus(tenant.id, id, "pending").catch(() => {});
      throw err;
    }
    const updated =
      (await dbFaqDraftStore.setStatus(tenant.id, id, "approved", doc.id)) ?? claimed;
    const res: FaqDraftActionResponse = { draft: updated, document: { id: doc.id } };
    return NextResponse.json(res, { status: 201 });
  });
}
