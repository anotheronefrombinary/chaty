/**
 * POST /v1/upload — the customer image-upload endpoint (SPEC §14.3).
 *
 * Thin transport wrapper: all logic (gate → anon-token auth → rate-limit →
 * magic-byte + size validation → EXIF strip → R2 PUT → presigned GET) lives in
 * @/lib/uploads.handleUpload. Gated on UPLOADS_S3_* — 503 uploads_not_configured
 * until a bucket is provisioned.
 */
import { handleUpload } from "@/lib/uploads";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request): Promise<Response> {
  return handleUpload(req);
}
