/**
 * Client contract for the FAQ-flywheel review queue (SPEC §16.6). The ONLY
 * module in apps/web that talks to /api/admin/faq-drafts*. Types are declared
 * locally (not imported from the server route) so the client bundle never chains
 * into the pg-backed server modules.
 *
 * Route shapes:
 *   GET   /api/admin/faq-drafts?status=&limit= → { items: FaqDraftView[] }
 *   PATCH /api/admin/faq-drafts/:id            → { draft, document? }
 *     body { action: "dismiss" } | { action: "approve", answer, title? }
 */
import { apiFetch } from "@/lib/api";

export interface FaqDraftView {
  id: string;
  question: string;
  questionDisplay: string;
  examples: string[];
  askCount: number;
  lastConversationId: string | null;
  lastAskedAt: string | null;
  status: "pending" | "approved" | "dismissed";
  approvedDocumentId: string | null;
  createdAt: string;
  updatedAt: string;
}

export function listFaqDrafts(limit = 6): Promise<FaqDraftView[]> {
  return apiFetch<{ items: FaqDraftView[] }>(
    `/api/admin/faq-drafts?status=pending&limit=${limit}`,
  ).then((r) => r.items);
}

export function approveFaqDraft(
  id: string,
  answer: string,
  title?: string,
): Promise<{ draft: FaqDraftView; document?: { id: string } }> {
  return apiFetch(`/api/admin/faq-drafts/${id}`, {
    method: "PATCH",
    body: JSON.stringify({ action: "approve", answer, ...(title ? { title } : {}) }),
  });
}

export function dismissFaqDraft(id: string): Promise<{ draft: FaqDraftView }> {
  return apiFetch(`/api/admin/faq-drafts/${id}`, {
    method: "PATCH",
    body: JSON.stringify({ action: "dismiss" }),
  });
}
