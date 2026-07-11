/**
 * Image validation + EXIF stripping (SPEC §14.3).
 *
 * PURE of any S3/network — so it runs (and is tested) with no credentials. Two
 * hard boundaries the spec requires:
 *   1. Type is decided by MAGIC BYTES, never the client Content-Type — a
 *      `.jpg`-named ZIP is rejected.
 *   2. The bytes are re-encoded through sharp, which DROPS all metadata by
 *      default (EXIF, GPS, thumbnails, comments). `.rotate()` first bakes the
 *      EXIF orientation into the pixels so the stripped image still displays
 *      upright. Nothing PII-bearing survives to the stored object.
 *
 * Only jpeg/png/webp are accepted; the output format matches the detected input
 * format (no silent transcoding of, say, a transparent png to jpeg).
 */
import sharp from "sharp";

export const MAX_UPLOAD_BYTES = 5 * 1024 * 1024; // 5 MB (§14.3)

export const ALLOWED_IMAGE_MIME = ["image/jpeg", "image/png", "image/webp"] as const;
export type AllowedImageMime = (typeof ALLOWED_IMAGE_MIME)[number];

/**
 * Sniff the image type from magic bytes. Returns null for anything that is not
 * one of the three allowed formats (the caller rejects null).
 */
export function sniffImageMime(bytes: Uint8Array): AllowedImageMime | null {
  // JPEG: FF D8 FF
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  // WebP: "RIFF" .... "WEBP"
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  return null;
}

export interface ProcessedImage {
  mime: AllowedImageMime;
  /** Re-encoded bytes with all metadata stripped. */
  bytes: Buffer;
  /** File extension for the stored object key. */
  ext: "jpg" | "png" | "webp";
}

export type ImageRejectReason = "empty" | "too_large" | "unsupported_type" | "decode_failed";

export type ValidateImageResult =
  | { ok: true; image: ProcessedImage }
  | { ok: false; reason: ImageRejectReason };

/**
 * Validate size + magic-byte type, then re-encode through sharp to strip EXIF
 * (and every other metadata block). Returns the cleaned bytes + resolved mime.
 * Never throws — a corrupt/hostile blob resolves to `decode_failed`.
 */
export async function validateAndStripImage(input: Uint8Array): Promise<ValidateImageResult> {
  if (input.byteLength === 0) return { ok: false, reason: "empty" };
  if (input.byteLength > MAX_UPLOAD_BYTES) return { ok: false, reason: "too_large" };

  const sniffed = sniffImageMime(input);
  if (!sniffed) return { ok: false, reason: "unsupported_type" };

  try {
    // `.rotate()` (no arg) auto-orients from the EXIF orientation tag, then the
    // re-encode discards ALL metadata (sharp keeps none unless withMetadata()).
    const pipeline = sharp(Buffer.from(input), { failOn: "error" }).rotate();

    if (sniffed === "image/png") {
      return { ok: true, image: { mime: "image/png", bytes: await pipeline.png().toBuffer(), ext: "png" } };
    }
    if (sniffed === "image/webp") {
      return { ok: true, image: { mime: "image/webp", bytes: await pipeline.webp().toBuffer(), ext: "webp" } };
    }
    return { ok: true, image: { mime: "image/jpeg", bytes: await pipeline.jpeg().toBuffer(), ext: "jpg" } };
  } catch {
    return { ok: false, reason: "decode_failed" };
  }
}
