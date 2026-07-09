/**
 * Documents service (SPEC §7.1 / §15.2) — create/list/refresh/delete for the
 * knowledge sources the ingest pipeline consumes.
 */
export {
  createDocumentInputSchema,
  httpUrlSchema,
  looksLikePdf,
  MAX_PDF_BYTES,
  MAX_TEXT_CHARS,
  MAX_TITLE_CHARS,
  type CreateDocumentInput,
  type ParsedCreateDocumentInput,
} from "./schemas";
export {
  createDocument,
  deleteDocument,
  ENQUEUE_FAILED_ERROR,
  listDocuments,
  refreshDocument,
  type DocumentRecord,
  type DocumentServiceDeps,
  type DocumentWithChunkCount,
  type EnqueueIngest,
} from "./service";
export {
  documentStoragePath,
  removeDocumentFile,
  uploadsRoot,
  writeDocumentFile,
  type StorageExtension,
} from "./storage";
