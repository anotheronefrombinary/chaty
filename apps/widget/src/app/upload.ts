/**
 * Client-side image pre-checks for the composer attach affordance (SPEC §14.3).
 * A courtesy gate only — the server re-validates size + MAGIC BYTES and strips
 * EXIF; this just gives instant feedback before spending a round-trip.
 */

export const MAX_UPLOAD_BYTES = 5 * 1024 * 1024; // 5 MB (mirrors the server)
export const ALLOWED_UPLOAD_TYPES = ["image/jpeg", "image/png", "image/webp"] as const;
export const UPLOAD_ACCEPT = ALLOWED_UPLOAD_TYPES.join(",");

/** Composer-level state for the single in-flight attachment (§14.3). */
export interface ComposerAttachment {
  status: "uploading" | "ready" | "error";
  /** Object-URL / presigned thumbnail preview. */
  previewUrl?: string;
  /** Human-readable error for the "error" status. */
  message?: string;
}

export type ImageCheck = { ok: true } | { ok: false; message: string };

/** Reject the wrong type or an oversized file before uploading. */
export function validateImageFile(file: File): ImageCheck {
  if (!(ALLOWED_UPLOAD_TYPES as readonly string[]).includes(file.type)) {
    return { ok: false, message: "Please choose a JPEG, PNG, or WebP image." };
  }
  if (file.size > MAX_UPLOAD_BYTES) {
    return { ok: false, message: "That image is over 5 MB — please choose a smaller one." };
  }
  return { ok: true };
}
