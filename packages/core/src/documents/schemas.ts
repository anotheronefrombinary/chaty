/**
 * Boundary schemas for the documents service (SPEC §7.1 sources, §15.2
 * Knowledge page). zod v4, strict objects — unknown keys fail loudly.
 *
 * Types accepted from admins: url | text | faq | pdf. The synthetic
 * 'catalog' document (SPEC §7.1 product pointer chunks) is owned by the
 * catalog write path and is NOT creatable, refreshable, or deletable here —
 * by construction (not in this union) and by predicate in the service.
 */
import { z } from "zod";

/** Hard cap for uploaded PDFs (route answers 413 above this). */
export const MAX_PDF_BYTES = 15 * 1024 * 1024;

/** Pasted text / FAQ size cap — far beyond any reasonable paste. */
export const MAX_TEXT_CHARS = 500_000;

export const MAX_TITLE_CHARS = 300;

const titleSchema = z.string().trim().min(1).max(MAX_TITLE_CHARS);

/**
 * http(s) URL only. Parsed with the URL constructor rather than a regex so
 * "javascript:", "file:", "ftp:" and friends are rejected structurally.
 */
export const httpUrlSchema = z
  .string()
  .trim()
  .min(1)
  .max(2048)
  .superRefine((value, ctx) => {
    let parsed: URL;
    try {
      parsed = new URL(value);
    } catch {
      ctx.addIssue({ code: "custom", message: "must be a valid URL" });
      return;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      ctx.addIssue({
        code: "custom",
        message: "only http(s) URLs can be crawled",
      });
    }
  });

const contentSchema = z
  .string()
  .min(1)
  .max(MAX_TEXT_CHARS)
  .refine((value) => value.trim().length > 0, {
    message: "content must not be blank",
  });

/** "%PDF-" — every real PDF starts with these five bytes. */
export function looksLikePdf(data: Uint8Array): boolean {
  return (
    data.length >= 5 &&
    data[0] === 0x25 && // %
    data[1] === 0x50 && // P
    data[2] === 0x44 && // D
    data[3] === 0x46 && // F
    data[4] === 0x2d // -
  );
}

export const createDocumentInputSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("url"),
    sourceUrl: httpUrlSchema,
    /** Optional — derived from the URL when absent. */
    title: titleSchema.optional(),
  }),
  z.strictObject({
    type: z.literal("text"),
    title: titleSchema,
    content: contentSchema,
  }),
  z.strictObject({
    type: z.literal("faq"),
    title: titleSchema,
    content: contentSchema,
  }),
  z.strictObject({
    type: z.literal("pdf"),
    title: titleSchema,
    /** Raw bytes (Buffer is a Uint8Array) — the route reads the multipart file. */
    data: z
      .instanceof(Uint8Array)
      .refine((data) => data.byteLength > 0, { message: "empty file" })
      .refine((data) => data.byteLength <= MAX_PDF_BYTES, {
        message: `PDF exceeds the ${MAX_PDF_BYTES / (1024 * 1024)} MB limit`,
      })
      .refine(looksLikePdf, {
        message: "file is not a PDF (missing %PDF- header)",
      }),
  }),
]);

export type CreateDocumentInput = z.input<typeof createDocumentInputSchema>;
export type ParsedCreateDocumentInput = z.output<
  typeof createDocumentInputSchema
>;
