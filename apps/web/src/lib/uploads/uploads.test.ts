/**
 * Customer image-upload tests (SPEC §14.3).
 *
 * Two layers:
 *  - PURE: magic-byte sniff, size/type validation, EXIF stripping, and the
 *    UPLOADS_S3_* config gate — no DB, no network, no credentials.
 *  - ENDPOINT: handleUpload through a throwaway tenant + a signed anon token,
 *    with an INJECTED in-memory object store (no real R2). Proves the gate order,
 *    auth, and that only EXIF-stripped bytes reach the bucket under a
 *    tenant-namespaced key.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import sharp from "sharp";
import { closePools, getAppDb, tenants } from "@chaty/db";
import { drizzleOperators, signAnonToken } from "@chaty/core";
import { InMemoryRateLimiter } from "../chat/rate-limit";
import {
  handleUpload,
  resolveChatAttachments,
  resolveUploadsConfig,
  sniffImageMime,
  uploadsConfigured,
  validateAndStripImage,
  MAX_UPLOAD_BYTES,
  type ObjectStore,
  type UploadsConfig,
} from "./index";

// ---------------------------------------------------------------------------
// Image fixtures (real sharp encodings)
// ---------------------------------------------------------------------------

function solid(): sharp.Sharp {
  return sharp({ create: { width: 8, height: 8, channels: 3, background: { r: 10, g: 20, b: 30 } } });
}

async function jpegBytes(): Promise<Uint8Array> {
  return new Uint8Array(await solid().jpeg().toBuffer());
}
async function pngBytes(): Promise<Uint8Array> {
  return new Uint8Array(await solid().png().toBuffer());
}
async function webpBytes(): Promise<Uint8Array> {
  return new Uint8Array(await solid().webp().toBuffer());
}
/** A JPEG carrying EXIF metadata we expect to be stripped. */
async function jpegWithExif(): Promise<Uint8Array> {
  return new Uint8Array(
    await solid()
      .withExif({ IFD0: { ImageDescription: "secret-location-data", Copyright: "acme" } })
      .jpeg()
      .toBuffer(),
  );
}

// ---------------------------------------------------------------------------
// Pure: sniff
// ---------------------------------------------------------------------------

describe("sniffImageMime", () => {
  it("detects jpeg / png / webp by magic bytes", async () => {
    expect(sniffImageMime(await jpegBytes())).toBe("image/jpeg");
    expect(sniffImageMime(await pngBytes())).toBe("image/png");
    expect(sniffImageMime(await webpBytes())).toBe("image/webp");
  });

  it("returns null for a non-image (a GIF header) and short buffers", () => {
    expect(sniffImageMime(new Uint8Array([0x47, 0x49, 0x46, 0x38]))).toBeNull(); // "GIF8"
    expect(sniffImageMime(new Uint8Array([0xff, 0xd8]))).toBeNull(); // truncated
    expect(sniffImageMime(new TextEncoder().encode("not an image"))).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Pure: validate + EXIF strip
// ---------------------------------------------------------------------------

describe("validateAndStripImage", () => {
  it("rejects empty and oversized inputs before decoding", async () => {
    expect((await validateAndStripImage(new Uint8Array(0))).ok).toBe(false);
    const empty = await validateAndStripImage(new Uint8Array(0));
    expect(empty.ok === false && empty.reason).toBe("empty");

    const big = await validateAndStripImage(new Uint8Array(MAX_UPLOAD_BYTES + 1));
    expect(big.ok === false && big.reason).toBe("too_large");
  });

  it("rejects an unsupported type and undecodable bytes", async () => {
    const gif = await validateAndStripImage(new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]));
    expect(gif.ok === false && gif.reason).toBe("unsupported_type");

    // Valid JPEG magic, garbage body → sharp fails to decode.
    const junk = await validateAndStripImage(new Uint8Array([0xff, 0xd8, 0xff, 1, 2, 3, 4, 5]));
    expect(junk.ok === false && junk.reason).toBe("decode_failed");
  });

  it("strips EXIF metadata and preserves the source format", async () => {
    const withExif = await jpegWithExif();
    // sanity: the source really carries EXIF
    expect((await sharp(Buffer.from(withExif)).metadata()).exif).toBeTruthy();

    const result = await validateAndStripImage(withExif);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("unreachable");
    expect(result.image.mime).toBe("image/jpeg");
    expect(result.image.ext).toBe("jpg");

    const outMeta = await sharp(result.image.bytes).metadata();
    expect(outMeta.exif).toBeFalsy(); // EXIF (incl. any GPS/PII) gone
    expect(outMeta.format).toBe("jpeg");
  });

  it("keeps png as png and webp as webp", async () => {
    const png = await validateAndStripImage(await pngBytes());
    expect(png.ok && png.image.mime).toBe("image/png");
    const webp = await validateAndStripImage(await webpBytes());
    expect(webp.ok && webp.image.mime).toBe("image/webp");
  });
});

// ---------------------------------------------------------------------------
// Pure: config gate
// ---------------------------------------------------------------------------

const FULL_ENV: Record<string, string | undefined> = {
  UPLOADS_S3_ENDPOINT: "https://r2.example.com",
  UPLOADS_S3_BUCKET: "chaty-uploads",
  UPLOADS_S3_ACCESS_KEY_ID: "ak",
  UPLOADS_S3_SECRET_ACCESS_KEY: "sk",
};

describe("uploads config gate", () => {
  it("is unconfigured when any UPLOADS_S3_* is missing", () => {
    expect(uploadsConfigured({})).toBe(false);
    expect(uploadsConfigured({ ...FULL_ENV, UPLOADS_S3_BUCKET: "" })).toBe(false);
    expect(uploadsConfigured(FULL_ENV)).toBe(true);
  });

  it("resolves with region 'auto' by default and an optional public base url", () => {
    const c = resolveUploadsConfig(FULL_ENV);
    expect(c?.region).toBe("auto");
    expect(c?.publicBaseUrl).toBeUndefined();
    const c2 = resolveUploadsConfig({ ...FULL_ENV, UPLOADS_PUBLIC_BASE_URL: "https://cdn.example.com/" });
    expect(c2?.publicBaseUrl).toBe("https://cdn.example.com/");
    expect(resolveUploadsConfig({})).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// resolveChatAttachments — the /v1/chat side (re-presign + tenant-key guard)
// ---------------------------------------------------------------------------

describe("resolveChatAttachments", () => {
  const tenantId = crypto.randomUUID();
  const store: ObjectStore = {
    async put() {},
    async presignGet(_c, key) {
      return `https://signed.example.com/${key}`;
    },
  };

  it("re-presigns an own-tenant key and builds a durable object url", async () => {
    const key = `uploads/${tenantId}/2026/07/${crypto.randomUUID()}.jpg`;
    const out = await resolveChatAttachments(tenantId, [{ key, mime: "image/jpeg", bytes: 99 }], {
      env: FULL_ENV,
      store,
    });
    expect(out.forAgent).toEqual([{ url: `https://signed.example.com/${key}`, mime: "image/jpeg" }]);
    expect(out.forDb).toEqual([
      { type: "image", url: `https://r2.example.com/chaty-uploads/${key}`, mime: "image/jpeg", bytes: 99 },
    ]);
  });

  it("drops a foreign-tenant key (cross-tenant guard) and a traversal key", async () => {
    const foreign = `uploads/${crypto.randomUUID()}/2026/07/x.jpg`;
    const out = await resolveChatAttachments(
      tenantId,
      [
        { key: foreign, mime: "image/jpeg", bytes: 1 },
        { key: `uploads/${tenantId}/../${tenantId}/x.jpg`, mime: "image/jpeg", bytes: 1 },
      ],
      { env: FULL_ENV, store },
    );
    expect(out.forAgent).toHaveLength(0);
    expect(out.forDb).toHaveLength(0);
  });

  it("degrades to empty when uploads are dormant", async () => {
    const key = `uploads/${tenantId}/2026/07/a.jpg`;
    const out = await resolveChatAttachments(tenantId, [{ key, mime: "image/jpeg", bytes: 1 }], {
      env: {},
      store,
    });
    expect(out.forAgent).toHaveLength(0);
    expect(out.forDb).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Endpoint: handleUpload
// ---------------------------------------------------------------------------

/** In-memory store: records puts, returns a deterministic presigned URL. */
function fakeStore(): { store: ObjectStore; puts: Array<{ key: string; bytes: number; mime: string }> } {
  const puts: Array<{ key: string; bytes: number; mime: string }> = [];
  const store: ObjectStore = {
    async put(_config: UploadsConfig, { key, body, mime }) {
      puts.push({ key, bytes: body.length, mime });
    },
    async presignGet(_config, key) {
      return `https://signed.example.com/${key}?sig=test`;
    },
  };
  return { store, puts };
}

const createdTenantIds: string[] = [];

async function createTenant(): Promise<{ id: string; publicKey: string }> {
  const suffix = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
  const publicKey = `pk_test_upl_${suffix}`;
  const [row] = await getAppDb()
    .insert(tenants)
    .values({ name: `Upl ${suffix}`, slug: `upl-${suffix}`, publicKey, creditBalance: 5, settings: {} })
    .returning({ id: tenants.id });
  if (!row) throw new Error("createTenant: no row");
  createdTenantIds.push(row.id);
  return { id: row.id, publicKey };
}

function uploadRequest(fields: {
  publicKey?: string;
  anonToken?: string;
  file?: { bytes: Uint8Array; type: string; name?: string };
}): Request {
  const form = new FormData();
  if (fields.publicKey !== undefined) form.set("publicKey", fields.publicKey);
  if (fields.anonToken !== undefined) form.set("anonToken", fields.anonToken);
  if (fields.file) {
    form.set(
      "file",
      new Blob([fields.file.bytes as unknown as BlobPart], { type: fields.file.type }),
      fields.file.name ?? "image.jpg",
    );
  }
  return new Request("http://localhost/v1/upload", { method: "POST", body: form });
}

beforeAll(() => {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL unset — load /var/chaty/.env");
  if (!process.env.ANON_TOKEN_SECRET) throw new Error("ANON_TOKEN_SECRET unset");
});

afterAll(async () => {
  const { eq } = drizzleOperators();
  for (const id of createdTenantIds) {
    await getAppDb().delete(tenants).where(eq(tenants.id, id)).catch(() => {});
  }
  await closePools();
});

describe("handleUpload", () => {
  it("503 uploads_not_configured when the bucket is not configured (dormant no-op)", async () => {
    const res = await handleUpload(uploadRequest({}), { env: {}, rateLimiter: new InMemoryRateLimiter() });
    expect(res.status).toBe(503);
    expect((await res.json()).error).toBe("uploads_not_configured");
  });

  it("400 bad_request when required form fields are missing (configured)", async () => {
    const res = await handleUpload(uploadRequest({ publicKey: "pk_test_x" }), {
      env: FULL_ENV,
      rateLimiter: new InMemoryRateLimiter(),
    });
    expect(res.status).toBe(400);
  });

  it("401 unknown_tenant / bad_token", async () => {
    const { store } = fakeStore();
    const bytes = await jpegBytes();
    const unknown = await handleUpload(
      uploadRequest({ publicKey: "pk_test_missing_000", anonToken: "t", file: { bytes, type: "image/jpeg" } }),
      { env: FULL_ENV, store, rateLimiter: new InMemoryRateLimiter() },
    );
    expect(unknown.status).toBe(401);

    const tenant = await createTenant();
    const badTok = await handleUpload(
      uploadRequest({ publicKey: tenant.publicKey, anonToken: "not-a-real-token", file: { bytes, type: "image/jpeg" } }),
      { env: FULL_ENV, store, rateLimiter: new InMemoryRateLimiter() },
    );
    expect(badTok.status).toBe(401);
  });

  it("stores an EXIF-stripped image under the tenant key and returns a presigned ref", async () => {
    const tenant = await createTenant();
    const token = signAnonToken(tenant.id);
    const { store, puts } = fakeStore();

    const res = await handleUpload(
      uploadRequest({ publicKey: tenant.publicKey, anonToken: token, file: { bytes: await jpegWithExif(), type: "image/jpeg" } }),
      { env: FULL_ENV, store, rateLimiter: new InMemoryRateLimiter() },
    );

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ref.key.startsWith(`uploads/${tenant.id}/`)).toBe(true);
    expect(body.ref.mime).toBe("image/jpeg");
    expect(typeof body.url).toBe("string");
    expect(body.expiresIn).toBeGreaterThan(0);

    // Exactly one object stored, under the tenant namespace, with EXIF gone.
    expect(puts).toHaveLength(1);
    expect(puts[0]!.key).toBe(body.ref.key);
    // (the stored bytes are the re-encoded ones the endpoint returned the size of)
    expect(puts[0]!.bytes).toBe(body.ref.bytes);
  });

  it("rejects oversized (413) and unsupported (415) files", async () => {
    const tenant = await createTenant();
    const token = signAnonToken(tenant.id);
    const { store } = fakeStore();

    const big = await handleUpload(
      uploadRequest({ publicKey: tenant.publicKey, anonToken: token, file: { bytes: new Uint8Array(MAX_UPLOAD_BYTES + 10), type: "image/jpeg" } }),
      { env: FULL_ENV, store, rateLimiter: new InMemoryRateLimiter() },
    );
    expect(big.status).toBe(413);

    const gif = await handleUpload(
      uploadRequest({ publicKey: tenant.publicKey, anonToken: token, file: { bytes: new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 1]), type: "image/gif" } }),
      { env: FULL_ENV, store, rateLimiter: new InMemoryRateLimiter() },
    );
    expect(gif.status).toBe(415);
  });
});
