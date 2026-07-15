/**
 * @/lib/uploads — customer image uploads → vision (SPEC §14.3). The
 * app/v1/upload/route.ts file is a thin wrapper over handleUpload; the helpers
 * are exported for the chat handler (attachment resolution) and tests.
 */
export { handleUpload, type UploadDeps } from "./handler";
export {
  resolveChatAttachments,
  EMPTY_ATTACHMENTS,
  type AttachmentRef,
  type AgentImageAttachment,
  type ResolvedAttachments,
  type ResolveAttachmentsDeps,
} from "./attachments";
export { uploadsConfigured, resolveUploadsConfig, type UploadsConfig } from "./config";
export {
  sniffImageMime,
  validateAndStripImage,
  MAX_UPLOAD_BYTES,
  ALLOWED_IMAGE_MIME,
  type AllowedImageMime,
  type ProcessedImage,
  type ValidateImageResult,
  type ImageRejectReason,
} from "./image";
export {
  s3ObjectStore,
  buildObjectKey,
  buildCatalogObjectKey,
  tenantKeyPrefix,
  durableObjectUrl,
  PRESIGN_TTL_SECONDS,
  type ObjectStore,
} from "./store";
