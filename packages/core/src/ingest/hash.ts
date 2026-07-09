/**
 * Chunk content hashing (SPEC §7.1 step 4): `content_hash` is sha256 (hex) of
 * the NORMALIZED chunk content, so cosmetic whitespace/unicode-form churn on a
 * re-crawl does not trigger a re-embed. Case is preserved — a real wording
 * change must always re-embed.
 *
 * Shared by the document pipeline and the product pointer-chunk path so the
 * "unchanged hashes are skipped" diff means the same thing everywhere.
 */
import { createHash } from "node:crypto";

/** Unicode NFC + collapse all whitespace runs to single spaces + trim. */
export function normalizeForHash(content: string): string {
  return content.normalize("NFC").replace(/\s+/g, " ").trim();
}

export function contentHashOf(content: string): string {
  return createHash("sha256").update(normalizeForHash(content), "utf8").digest("hex");
}

/** Collapse whitespace for display/content assembly (keeps case/punctuation). */
export function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}
