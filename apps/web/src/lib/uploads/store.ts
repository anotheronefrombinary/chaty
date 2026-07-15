/**
 * S3-compatible (R2) object store for customer image uploads (SPEC §14.3).
 *
 * PUTs the EXIF-stripped bytes and mints a SHORT-LIVED presigned GET URL that a
 * vision model can fetch for a few minutes. The object key is namespaced by
 * tenant — `uploads/<tenantId>/<yyyy>/<mm>/<uuid>.<ext>` — which is the sole
 * cross-tenant boundary for the store: the chat handler only ever re-presigns a
 * key whose prefix matches the requesting tenant (a foreign key is rejected like
 * any cross-tenant 404).
 *
 * The AWS SDK client is lazily built and cached per credential set; construction
 * makes NO network call, so importing this module when uploads are dormant is
 * free. All live calls are made only after the caller has checked
 * uploadsConfigured().
 */
import { GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import type { UploadsConfig } from "./config";
import type { AllowedImageMime } from "./image";

/** Presigned GET lifetime. Short — the vision model fetches within seconds of send. */
export const PRESIGN_TTL_SECONDS = 600;

let cached: { key: string; client: S3Client } | null = null;

function clientFor(config: UploadsConfig): S3Client {
  const cacheKey = `${config.endpoint}|${config.region}|${config.accessKeyId}`;
  if (cached && cached.key === cacheKey) return cached.client;
  const client = new S3Client({
    endpoint: config.endpoint,
    region: config.region,
    forcePathStyle: true, // R2 / S3-compatible path-style addressing
    credentials: {
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
    },
  });
  cached = { key: cacheKey, client };
  return client;
}

/** Build the tenant-namespaced object key for a fresh upload. */
export function buildObjectKey(tenantId: string, ext: string, now: Date = new Date()): string {
  const yyyy = now.getUTCFullYear();
  const mm = String(now.getUTCMonth() + 1).padStart(2, "0");
  return `uploads/${tenantId}/${yyyy}/${mm}/${crypto.randomUUID()}.${ext}`;
}

/** The exact prefix a tenant's keys must start with (cross-tenant guard). */
export function tenantKeyPrefix(tenantId: string): string {
  return `uploads/${tenantId}/`;
}

/** v1.3 §6: catalog images live under a DISTINCT prefix from chat attachments. */
export function buildCatalogObjectKey(tenantId: string, ext: string, now: Date = new Date()): string {
  const yyyy = now.getUTCFullYear();
  const mm = String(now.getUTCMonth() + 1).padStart(2, "0");
  return `tenants/${tenantId}/catalog/${yyyy}/${mm}/${crypto.randomUUID()}.${ext}`;
}

/**
 * A durable, server-generated object reference persisted in messages.attachments
 * (`url`). NOT presigned (it expires); it is the canonical object URL that admin
 * tooling re-presigns for display. Uses the public base URL when the bucket is
 * public, else the path-style endpoint/bucket/key.
 */
export function durableObjectUrl(config: UploadsConfig, key: string): string {
  if (config.publicBaseUrl) {
    return `${config.publicBaseUrl.replace(/\/+$/, "")}/${key}`;
  }
  return `${config.endpoint.replace(/\/+$/, "")}/${config.bucket}/${key}`;
}

export interface ObjectStore {
  put(config: UploadsConfig, args: { key: string; body: Uint8Array; mime: AllowedImageMime }): Promise<void>;
  presignGet(config: UploadsConfig, key: string): Promise<string>;
}

/** The real R2/S3 store (default). Tests inject a fake implementing ObjectStore. */
export const s3ObjectStore: ObjectStore = {
  async put(config, { key, body, mime }) {
    await clientFor(config).send(
      new PutObjectCommand({
        Bucket: config.bucket,
        Key: key,
        Body: body,
        ContentType: mime,
        CacheControl: "private, max-age=600",
      }),
    );
  },
  async presignGet(config, key) {
    return getSignedUrl(clientFor(config), new GetObjectCommand({ Bucket: config.bucket, Key: key }), {
      expiresIn: PRESIGN_TTL_SECONDS,
    });
  },
};
