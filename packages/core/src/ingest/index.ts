/**
 * @chaty/core/ingest — the SPEC §7.1 ingestion pipeline.
 *
 * Consumers:
 *  - apps/worker jobs/ingest.ts → ingestDocument (one job per document)
 *  - products service           → syncProductPointerBestEffort (pointer chunks)
 *  - admin routes (week 2)      → enqueue only; nothing here serves HTTP
 */
export { IngestError } from "./errors";
export { contentHashOf, normalizeForHash, normalizeWhitespace } from "./hash";
export {
  chunkFaq,
  chunkHtml,
  chunkText,
  type BuiltChunk,
  type ChunkOptions,
  type FaqChunkResult,
} from "./chunker";
export {
  CRAWL_PAGE_CAP,
  CRAWL_USER_AGENT,
  SCANNED_PDF_HINT,
  crawlSite,
  extractPage,
  fetchPdfText,
  isInScope,
  readStoredText,
  resolveStoragePath,
  type CrawlOptions,
  type CrawlResult,
  type CrawlStats,
  type CrawledPage,
} from "./fetchers";
export {
  ingestDocument,
  type ChunkMetadata,
  type IngestDeps,
  type IngestResult,
} from "./pipeline";
export {
  CATALOG_DOCUMENT_TITLE,
  oneLineDescription,
  pointerContent,
  syncProductPointerBestEffort,
  upsertProductPointerChunks,
  type PointerDeps,
  type PointerSyncResult,
} from "./pointer";
