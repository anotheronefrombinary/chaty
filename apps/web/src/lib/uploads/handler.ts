/**
 * POST /v1/upload — the customer image-upload endpoint (SPEC §14.3).
 *
 * This function IS the endpoint (app/v1/upload/route.ts is a one-liner over it),
 * mirroring lib/chat/handler.ts. It is DI-shaped so the gate, validation, and S3
 * put/presign are unit-testable without a real bucket.
 *
 * Gate order (mirrors §14.1's chat gate, minus the credit machinery — an upload
 * spends no credit; the reply it later rides does):
 *   0. uploads configured?          → 503 uploads_not_configured (dormant)
 *   1. parse multipart form         → 400 bad_request
 *   2. resolve tenant by public_key → 401 unknown_tenant
 *   3. verify anon token            → 401 bad_token
 *   4. rate-limit anonId + IP       → 429 rate_limited
 *   5. size + magic-byte type       → 413 too_large / 415 unsupported_type / 422
 *   6. EXIF strip (sharp) → PUT → presigned GET → { ref, url }
 *
 * No customer PII is logged: the only image byte that leaves this process goes to
 * the bucket; log lines carry sizes/mime/keys, never contents.
 */
import { verifyAnonToken } from "@chaty/core";
import { z } from "zod";
import { clientIp } from "../chat/http";
import { rateLimiter as defaultRateLimiter, type RateLimiter } from "../chat/rate-limit";
import { getTenantByPublicKey } from "../chat/tenant";
import { HOUR_MS, LIMITS } from "../chat/constants";
import { resolveUploadsConfig } from "./config";
import { MAX_UPLOAD_BYTES, validateAndStripImage, type ImageRejectReason } from "./image";
import { buildObjectKey, s3ObjectStore, PRESIGN_TTL_SECONDS, type ObjectStore } from "./store";

export interface UploadDeps {
  rateLimiter: RateLimiter;
  store: ObjectStore;
  env: Record<string, string | undefined>;
}

function withDefaults(deps?: Partial<UploadDeps>): UploadDeps {
  return {
    rateLimiter: deps?.rateLimiter ?? defaultRateLimiter,
    store: deps?.store ?? s3ObjectStore,
    env: deps?.env ?? process.env,
  };
}

const publicKeyField = z.string().min(1).max(128);
const anonTokenField = z.string().min(1).max(512);

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

/** Map an image-validation rejection to an HTTP status + error code. */
function rejectResponse(reason: ImageRejectReason): Response {
  switch (reason) {
    case "too_large":
      return json({ error: "too_large", maxBytes: MAX_UPLOAD_BYTES }, 413);
    case "unsupported_type":
      return json({ error: "unsupported_type" }, 415);
    case "empty":
    case "decode_failed":
      return json({ error: "invalid_image" }, 422);
  }
}

function logUpload(event: string, fields: Record<string, unknown>): void {
  // No PII / no image contents — sizes, mime, key, tenant only.
  console.log(JSON.stringify({ level: "info", source: "chaty.upload", event, ...fields }));
}

export async function handleUpload(req: Request, depsInput?: Partial<UploadDeps>): Promise<Response> {
  const deps = withDefaults(depsInput);

  // 0. GATED — dormant until an R2/S3 bucket is configured.
  const config = resolveUploadsConfig(deps.env);
  if (!config) return json({ error: "uploads_not_configured" }, 503);

  // 1. multipart form: publicKey, anonToken, file.
  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return json({ error: "bad_request" }, 400);
  }
  const publicKey = publicKeyField.safeParse(form.get("publicKey"));
  const anonToken = anonTokenField.safeParse(form.get("anonToken"));
  const file = form.get("file");
  if (!publicKey.success || !anonToken.success || !(file instanceof Blob)) {
    return json({ error: "bad_request" }, 400);
  }

  // 2. resolve tenant.
  const tenant = await getTenantByPublicKey(publicKey.data);
  if (!tenant) return json({ error: "unknown_tenant" }, 401);

  // 3. verify the signed anon token (never a raw client id).
  const claim = verifyAnonToken(tenant.id, anonToken.data);
  if (!claim) return json({ error: "bad_token" }, 401);

  // 4. rate-limit: per anon + per IP (§14.1 posture).
  const ip = clientIp(req.headers);
  const anonHit = await deps.rateLimiter.hit(
    `upload:anon:${tenant.id}:${claim.anonId}`,
    LIMITS.uploadAnonPerHour,
    HOUR_MS,
  );
  if (!anonHit.allowed) return json({ error: "rate_limited" }, 429);
  const ipHit = await deps.rateLimiter.hit(`upload:ip:${ip}`, LIMITS.uploadIpPerHour, HOUR_MS);
  if (!ipHit.allowed) return json({ error: "rate_limited" }, 429);

  // 5. cheap size short-circuit before buffering the whole blob.
  if (file.size > MAX_UPLOAD_BYTES) return json({ error: "too_large", maxBytes: MAX_UPLOAD_BYTES }, 413);
  const raw = new Uint8Array(await file.arrayBuffer());

  // Validate magic bytes + strip EXIF (never trust the client Content-Type).
  const result = await validateAndStripImage(raw);
  if (!result.ok) return rejectResponse(result.reason);
  const { image } = result;

  // 6. PUT the cleaned bytes → presigned GET URL.
  const key = buildObjectKey(tenant.id, image.ext);
  try {
    await deps.store.put(config, { key, body: image.bytes, mime: image.mime });
  } catch (err) {
    console.error(
      JSON.stringify({ level: "error", source: "chaty.upload", event: "put_failed", tenantId: tenant.id, error: String(err) }),
    );
    return json({ error: "upload_failed" }, 502);
  }
  const url = await deps.store.presignGet(config, key);

  logUpload("stored", { tenantId: tenant.id, mime: image.mime, bytes: image.bytes.length, key });
  return json(
    {
      ref: { key, mime: image.mime, bytes: image.bytes.length },
      url,
      expiresIn: PRESIGN_TTL_SECONDS,
    },
    200,
  );
}
