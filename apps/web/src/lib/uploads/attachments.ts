/**
 * Resolve the image-attachment refs a /v1/chat request carries into (a) fetchable
 * presigned URLs for the vision model and (b) durable rows for
 * messages.attachments (SPEC §14.3).
 *
 * A ref is the opaque stored object `key` (+ its mime/bytes) returned by
 * /v1/upload — NEVER a client-supplied raw URL. This module re-presigns the key
 * SERVER-SIDE, and only after asserting the key is inside the requesting
 * tenant's namespace (`uploads/<tenantId>/…`). A foreign or malformed key is
 * rejected — the same cross-tenant boundary the rest of the app enforces.
 *
 * When uploads are dormant (no UPLOADS_S3_*), resolution yields empty lists: the
 * chat turn silently degrades to text-only rather than erroring.
 */
import type { MessageAttachment } from "@chaty/db";
import { resolveUploadsConfig, type UploadsConfig } from "./config";
import type { AllowedImageMime } from "./image";
import { durableObjectUrl, s3ObjectStore, tenantKeyPrefix, type ObjectStore } from "./store";

export interface AttachmentRef {
  key: string;
  mime: AllowedImageMime;
  bytes: number;
}

/** An image part the agent turns into an AI SDK file part (fetchable URL + mime). */
export interface AgentImageAttachment {
  url: string;
  mime: string;
}

export interface ResolvedAttachments {
  /** Presigned, short-lived — handed to runAgent as image parts. */
  forAgent: AgentImageAttachment[];
  /** Durable rows persisted in messages.attachments. */
  forDb: MessageAttachment[];
}

export const EMPTY_ATTACHMENTS: ResolvedAttachments = { forAgent: [], forDb: [] };

export interface ResolveAttachmentsDeps {
  env?: Record<string, string | undefined>;
  store?: ObjectStore;
}

/** True when the key is inside this tenant's namespace and path-safe. */
function keyBelongsToTenant(key: string, tenantId: string): boolean {
  if (!key.startsWith(tenantKeyPrefix(tenantId))) return false;
  // No path traversal / absolute segments; the upload endpoint only ever mints
  // `uploads/<uuid tenant>/<yyyy>/<mm>/<uuid>.<ext>`.
  if (key.includes("..") || key.includes("//")) return false;
  return /^uploads\/[A-Za-z0-9/_.-]+$/.test(key);
}

/**
 * Resolve refs into agent image parts + durable rows. Skips (drops) refs that do
 * not belong to the tenant or when uploads are unconfigured — a bad/foreign ref
 * never fails the whole chat turn, it just isn't shown to the model.
 */
export async function resolveChatAttachments(
  tenantId: string,
  refs: readonly AttachmentRef[] | undefined,
  deps: ResolveAttachmentsDeps = {},
): Promise<ResolvedAttachments> {
  if (!refs || refs.length === 0) return EMPTY_ATTACHMENTS;
  const config: UploadsConfig | null = resolveUploadsConfig(deps.env ?? process.env);
  if (!config) return EMPTY_ATTACHMENTS; // dormant → text-only
  const store = deps.store ?? s3ObjectStore;

  const forAgent: AgentImageAttachment[] = [];
  const forDb: MessageAttachment[] = [];
  for (const ref of refs) {
    if (!keyBelongsToTenant(ref.key, tenantId)) continue;
    const url = await store.presignGet(config, ref.key);
    forAgent.push({ url, mime: ref.mime });
    forDb.push({ type: "image", url: durableObjectUrl(config, ref.key), mime: ref.mime, bytes: ref.bytes });
  }
  return { forAgent, forDb };
}
