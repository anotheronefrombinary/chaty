/**
 * POST /api/admin/products/images — §6 admin catalog-image upload.
 * ADMIN-SESSION auth (requireTenant — not the anon-token path), multipart
 * form field `file`. Gated on UPLOADS_S3_* exactly like /v1/upload (503
 * uploads_not_configured when absent). Reuses the SAME validation pipeline as
 * the chat-attachment route (magic-byte sniff, MAX_UPLOAD_BYTES, EXIF strip,
 * s3ObjectStore) but under the DISTINCT catalog key prefix
 * tenants/{tenantId}/catalog/… (never the chat-attachment prefix) and a
 * PER-TENANT (not per-anonId) rate limit. Returns { url } — the DURABLE
 * canonical object URL for product_images.url / brands.logo_url /
 * categories.image_url (a presigned link would expire out of the catalog).
 */
import { NextResponse } from "next/server";
import { requireTenant } from "../../../../../lib/guard";
import { rateLimiter } from "../../../../../lib/chat/rate-limit";
import { HOUR_MS } from "../../../../../lib/chat/constants";
import {
  buildCatalogObjectKey,
  durableObjectUrl,
  MAX_UPLOAD_BYTES,
  resolveUploadsConfig,
  s3ObjectStore,
  validateAndStripImage,
} from "../../../../../lib/uploads";
import { withRouteErrors } from "../../products/_lib";

const CATALOG_UPLOADS_PER_HOUR = 120;

export async function POST(request: Request): Promise<Response> {
  return withRouteErrors(async () => {
    const { tenant } = await requireTenant();
    const config = resolveUploadsConfig(process.env);
    if (!config) {
      return NextResponse.json({ error: "uploads_not_configured" }, { status: 503 });
    }
    const hit = await rateLimiter.hit(
      `catalog-upload:tenant:${tenant.id}`,
      CATALOG_UPLOADS_PER_HOUR,
      HOUR_MS,
    );
    if (!hit.allowed) {
      return NextResponse.json({ error: "rate_limited" }, { status: 429 });
    }
    let form: FormData;
    try {
      form = await request.formData();
    } catch {
      return NextResponse.json({ error: "bad_request" }, { status: 400 });
    }
    const file = form.get("file");
    if (!(file instanceof Blob)) {
      return NextResponse.json({ error: "bad_request" }, { status: 400 });
    }
    if (file.size > MAX_UPLOAD_BYTES) {
      return NextResponse.json(
        { error: "too_large", maxBytes: MAX_UPLOAD_BYTES },
        { status: 413 },
      );
    }
    const raw = new Uint8Array(await file.arrayBuffer());
    const result = await validateAndStripImage(raw);
    if (!result.ok) {
      const status =
        result.reason === "too_large" ? 413 : result.reason === "unsupported_type" ? 415 : 422;
      return NextResponse.json({ error: result.reason }, { status });
    }
    const key = buildCatalogObjectKey(tenant.id, result.image.ext);
    await s3ObjectStore.put(config, {
      key,
      body: result.image.bytes,
      mime: result.image.mime,
    });
    return NextResponse.json({ url: durableObjectUrl(config, key) });
  });
}
