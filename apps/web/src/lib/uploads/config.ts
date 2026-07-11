/**
 * Uploads configuration (SPEC §14.3 customer image uploads).
 *
 * The whole feature is GATED on an S3-compatible bucket (R2) configured via the
 * UPLOADS_S3_* env vars. When any is unset the feature is DORMANT: the upload
 * endpoint 503s `uploads_not_configured`, the chat handler silently drops any
 * attachment refs (text-only), and the widget config reports uploads disabled so
 * the composer never shows the attach button. Same belt as Turnstile / Stripe /
 * the LiteLLM key — build the full path, gate the live call on the credential.
 *
 * R2 note: R2 has no meaningful region, so `region` defaults to "auto" and the
 * client always uses path-style addressing (forcePathStyle) against the custom
 * endpoint.
 */

export interface UploadsConfig {
  endpoint: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  region: string;
  /** Optional public base URL (public bucket / CDN) for the durable stored ref. */
  publicBaseUrl?: string;
}

function trimmed(value: string | undefined): string {
  return typeof value === "string" ? value.trim() : "";
}

/** True only when every required UPLOADS_S3_* credential is present. */
export function uploadsConfigured(env: Record<string, string | undefined> = process.env): boolean {
  return (
    trimmed(env.UPLOADS_S3_ENDPOINT) !== "" &&
    trimmed(env.UPLOADS_S3_BUCKET) !== "" &&
    trimmed(env.UPLOADS_S3_ACCESS_KEY_ID) !== "" &&
    trimmed(env.UPLOADS_S3_SECRET_ACCESS_KEY) !== ""
  );
}

/** The resolved config, or null when uploads are not configured (dormant). */
export function resolveUploadsConfig(
  env: Record<string, string | undefined> = process.env,
): UploadsConfig | null {
  if (!uploadsConfigured(env)) return null;
  const publicBaseUrl = trimmed(env.UPLOADS_PUBLIC_BASE_URL);
  return {
    endpoint: trimmed(env.UPLOADS_S3_ENDPOINT),
    bucket: trimmed(env.UPLOADS_S3_BUCKET),
    accessKeyId: trimmed(env.UPLOADS_S3_ACCESS_KEY_ID),
    secretAccessKey: trimmed(env.UPLOADS_S3_SECRET_ACCESS_KEY),
    region: trimmed(env.UPLOADS_S3_REGION) || "auto",
    ...(publicBaseUrl !== "" ? { publicBaseUrl } : {}),
  };
}
