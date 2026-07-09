/**
 * Client-side contract for the admin documents API (SPEC §7.1 / §15.2).
 * This is the ONLY module in apps/web that talks to /api/admin/documents.
 *
 * Route shapes (the core service owns validation):
 *   GET    /api/admin/documents             → { items: AdminDocument[] }
 *   POST   /api/admin/documents             → created document (JSON for
 *                                             url/text/faq; multipart for pdf)
 *   POST   /api/admin/documents/:id/refresh → refreshed document
 *   DELETE /api/admin/documents/:id         → { ok: true, id }
 */
import { apiFetch, readApiError } from "@/lib/api";

// ---------------------------------------------------------------------------
// Serialized row types — @chaty/core returns drizzle rows; over JSON the
// timestamps become ISO strings.
// ---------------------------------------------------------------------------

/** User-facing types only — the synthetic 'catalog' document is never listed. */
export type DocumentType = "url" | "pdf" | "text" | "faq";
export type DocumentStatus = "pending" | "syncing" | "synced" | "failed";

export interface AdminDocument {
  id: string;
  type: DocumentType;
  title: string | null;
  sourceUrl: string | null;
  status: DocumentStatus;
  /** Failure hint shown when status = 'failed' (SPEC §7.1). */
  error: string | null;
  lastSyncedAt: string | null;
  createdAt: string;
  chunkCount: number;
}

/** A document is "in flight" while the ingest worker owns it. */
export function isDocumentBusy(doc: AdminDocument): boolean {
  return doc.status === "pending" || doc.status === "syncing";
}

/**
 * Mirrors MAX_PDF_BYTES in @chaty/core/src/documents/schemas.ts. Kept as a
 * literal so the client bundle never chains into the pg-dependent core
 * barrel; the server enforces the real limit (413).
 */
export const MAX_PDF_BYTES = 15 * 1024 * 1024;

/** JSON create payloads (PDFs go through uploadPdfDocument instead). */
export type CreateDocumentPayload =
  | { type: "url"; sourceUrl: string; title?: string }
  | { type: "text"; title: string; content: string }
  | { type: "faq"; title: string; content: string };

// ---------------------------------------------------------------------------
// API calls
// ---------------------------------------------------------------------------

export async function listDocuments(): Promise<AdminDocument[]> {
  const response = await apiFetch<{ items: AdminDocument[] }>(
    "/api/admin/documents",
  );
  return response.items;
}

export function createDocument(
  payload: CreateDocumentPayload,
): Promise<AdminDocument> {
  return apiFetch<AdminDocument>("/api/admin/documents", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

/**
 * Multipart upload — plain fetch on purpose: apiFetch stamps a JSON
 * content-type on any body, while FormData must let the browser set the
 * multipart boundary itself.
 */
export async function uploadPdfDocument(
  file: File,
  title?: string,
): Promise<AdminDocument> {
  const form = new FormData();
  form.set("type", "pdf");
  form.set("file", file);
  if (title !== undefined && title.trim() !== "") form.set("title", title.trim());
  const response = await fetch("/api/admin/documents", {
    method: "POST",
    body: form,
  });
  if (!response.ok) throw await readApiError(response);
  return (await response.json()) as AdminDocument;
}

/** The refresh route returns the bare row (no chunk count) — callers
 * invalidate the list query rather than patching the cache. */
export function refreshDocument(
  id: string,
): Promise<Omit<AdminDocument, "chunkCount">> {
  return apiFetch<Omit<AdminDocument, "chunkCount">>(
    `/api/admin/documents/${encodeURIComponent(id)}/refresh`,
    { method: "POST" },
  );
}

export function deleteDocument(
  id: string,
): Promise<{ ok: boolean; id: string }> {
  return apiFetch<{ ok: boolean; id: string }>(
    `/api/admin/documents/${encodeURIComponent(id)}`,
    { method: "DELETE" },
  );
}
