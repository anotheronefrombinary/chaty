/**
 * GET  /api/admin/documents — list with chunk counts (SPEC §15.2 Knowledge)
 * POST /api/admin/documents — create + enqueue ingest (SPEC §7.1)
 *   - application/json          → { type: "url" | "text" | "faq", ... }
 *   - multipart/form-data       → PDF upload: fields `file` (required) and
 *                                 `title` (optional, defaults to file name)
 *
 * Thin per CLAUDE.md: requireTenant() → zod (createDocumentInputSchema runs
 * inside the core service; the multipart branch pre-validates the upload) →
 * core service (which opens withTenant itself) → NextResponse.json.
 *
 * PDF boundary checks (before any bytes are buffered where possible):
 *   - declared content-type must be application/pdf     → 415
 *   - size above the 15 MB cap                          → 413
 *   - magic bytes must be %PDF-                         → 400
 * The core schema re-verifies size and magic bytes (defense in depth).
 */
import {
  createDocument,
  listDocuments,
  looksLikePdf,
  MAX_PDF_BYTES,
} from "@chaty/core";
import { type NextRequest, NextResponse } from "next/server";
import { requireTenant } from "../../../../lib/guard";
import { badRequest, readJsonBody, withRouteErrors } from "./_lib";

export async function GET(): Promise<Response> {
  return withRouteErrors(async () => {
    const { tenant } = await requireTenant();
    return NextResponse.json({ items: await listDocuments(tenant.id) });
  });
}

async function createFromMultipart(
  tenantId: string,
  request: NextRequest,
): Promise<Response> {
  const form = await request.formData();

  const typeField = form.get("type");
  if (typeField !== null && typeField !== "pdf") {
    return badRequest(
      "invalid_input",
      "Multipart uploads are for PDFs only — send url/text/faq documents as JSON.",
    );
  }

  const file = form.get("file");
  if (!(file instanceof File)) {
    return badRequest(
      "invalid_input",
      'Attach the PDF as the "file" form field.',
    );
  }
  if (file.type !== "application/pdf") {
    return NextResponse.json(
      {
        error: "unsupported_media_type",
        message: "Only PDF files are supported (content-type application/pdf).",
      },
      { status: 415 },
    );
  }
  if (file.size > MAX_PDF_BYTES) {
    return NextResponse.json(
      {
        error: "file_too_large",
        message: `PDF exceeds the ${MAX_PDF_BYTES / (1024 * 1024)} MB limit.`,
      },
      { status: 413 },
    );
  }

  const data = Buffer.from(await file.arrayBuffer());
  if (!looksLikePdf(data)) {
    return badRequest(
      "not_a_pdf",
      "That file is not a PDF (missing %PDF- header). Scanned images renamed to .pdf are not supported.",
    );
  }

  const titleField = form.get("title");
  const title =
    (typeof titleField === "string" && titleField.trim() !== ""
      ? titleField.trim()
      : file.name.trim() || "Untitled PDF"
    ).slice(0, 300);

  const doc = await createDocument(tenantId, { type: "pdf", title, data });
  return NextResponse.json(doc, { status: 201 });
}

export async function POST(request: NextRequest): Promise<Response> {
  return withRouteErrors(async () => {
    const { tenant } = await requireTenant();

    const contentType = request.headers.get("content-type") ?? "";
    if (contentType.includes("multipart/form-data")) {
      return createFromMultipart(tenant.id, request);
    }

    const body = await readJsonBody(request);
    if (
      typeof body === "object" &&
      body !== null &&
      (body as { type?: unknown }).type === "pdf"
    ) {
      return badRequest(
        "invalid_input",
        "PDF documents must be uploaded as multipart/form-data.",
      );
    }
    const doc = await createDocument(tenant.id, body);
    return NextResponse.json(doc, { status: 201 });
  });
}
