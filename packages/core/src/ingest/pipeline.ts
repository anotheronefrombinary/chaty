/**
 * ingestDocument — SPEC §7.1 end to end: fetch → chunk → hash-diff → embed →
 * store, one document per call (the worker's ingest queue runs exactly this).
 *
 * Status flow: pending → syncing → synced | failed (+ error hint,
 * last_synced_at on success).
 *
 * Transaction shape (iron rules): every DB step is its own withTenant unit —
 * status flips, the diff read, and the final write each open one transaction;
 * network I/O (crawl, PDF read, embeddings) NEVER runs inside a transaction.
 * The final write re-reads existing chunk hashes inside its own transaction,
 * so a concurrent ingest of the same document converges instead of
 * double-inserting.
 *
 * Cost model (SPEC: "refreshes cost near zero"): chunks are diffed by
 * content_hash (sha256 of normalized content) — unchanged hashes keep their
 * existing row + embedding untouched (metadata/token_count refreshed), only
 * genuinely new content is embedded, rows whose hash disappeared are deleted.
 */
import { chunks as chunksTable, documents, withTenant, type TenantTx } from "@chaty/db";
import { z } from "zod";
import { getEmbeddingClient, toVec, type EmbeddingClient } from "../embeddings/index";
import { drizzleOperators } from "../products/operators";
import { chunkFaq, chunkHtml, chunkText, type BuiltChunk } from "./chunker";
import { IngestError } from "./errors";
import { crawlSite, fetchPdfText, readStoredText, type CrawlStats } from "./fetchers";
import { contentHashOf } from "./hash";

const idSchema = z.uuid();

/** Rows per INSERT batch — 1536-dim vectors are ~30 KB of text each. */
const INSERT_BATCH_ROWS = 20;
/** documents.error is an admin-facing hint, not a stack-trace dump. */
const ERROR_HINT_MAX = 500;

export interface ChunkMetadata {
  source_url: string | null;
  breadcrumb: string;
  position: number;
  /** faq documents that fell back to plain-text chunking (chunker contract). */
  faq_fallback?: boolean;
  [key: string]: unknown;
}

export interface IngestDeps {
  /** Injectable for tests (spy on embedBatch); defaults to the env-configured client. */
  embeddingClient?: EmbeddingClient;
  /** Env source for UPLOADS_DIR resolution; defaults to process.env. */
  env?: Record<string, string | undefined>;
}

export interface IngestResult {
  documentId: string;
  status: "synced" | "failed" | "skipped";
  /** Set when status = failed | skipped. */
  error?: string;
  chunks: { total: number; inserted: number; kept: number; deleted: number };
  /** Number of chunks actually sent to the embedding API (≙ spend). */
  embedded: number;
  crawl?: CrawlStats;
}

interface DesiredChunk extends BuiltChunk {
  contentHash: string;
  metadata: ChunkMetadata;
}

/* ------------------------------------------------------------ fetch+chunk */

interface FetchedContent {
  desired: DesiredChunk[];
  crawl?: CrawlStats;
  /** Crawled page title used to backfill an untitled url document. */
  discoveredTitle?: string;
}

type DocumentRow = typeof documents.$inferSelect;

async function fetchAndChunk(doc: DocumentRow, deps: IngestDeps): Promise<FetchedContent> {
  const env = deps.env ?? process.env;
  const fallbackTitle = doc.title ?? "";

  switch (doc.type) {
    case "url": {
      if (doc.sourceUrl === null || doc.sourceUrl.trim() === "") {
        throw new IngestError("document has no source URL", { permanent: true });
      }
      const { pages, stats } = await crawlSite(doc.sourceUrl, { env });
      if (pages.length === 0) {
        throw new IngestError(
          "no crawlable pages found — check that the URL is reachable and robots.txt allows chatybot",
          { permanent: true },
        );
      }
      const desired: DesiredChunk[] = [];
      for (const page of pages) {
        const title = page.title || fallbackTitle;
        const built =
          page.contentHtml !== ""
            ? chunkHtml(title, page.contentHtml)
            : chunkText(title, page.text);
        for (const chunk of built) {
          desired.push(toDesired(chunk, { source_url: page.url, breadcrumb: chunk.breadcrumb, position: 0 }));
        }
      }
      const first = pages[0];
      return {
        desired,
        crawl: stats,
        ...(first !== undefined && first.title !== "" ? { discoveredTitle: first.title } : {}),
      };
    }
    case "pdf": {
      const storagePath = requireStoragePath(doc);
      const text = await fetchPdfText(storagePath, env);
      const built = chunkText(fallbackTitle || storagePath.replace(/\.pdf$/i, ""), text);
      return {
        desired: built.map((chunk) =>
          toDesired(chunk, { source_url: doc.sourceUrl, breadcrumb: chunk.breadcrumb, position: 0 }),
        ),
      };
    }
    case "text": {
      const text = await readStoredText(requireStoragePath(doc), env);
      const built = chunkText(fallbackTitle, text);
      return {
        desired: built.map((chunk) =>
          toDesired(chunk, { source_url: doc.sourceUrl, breadcrumb: chunk.breadcrumb, position: 0 }),
        ),
      };
    }
    case "faq": {
      const text = await readStoredText(requireStoragePath(doc), env);
      const { chunks: built, pairedAsFaq } = chunkFaq(fallbackTitle, text);
      return {
        desired: built.map((chunk) =>
          toDesired(chunk, {
            source_url: doc.sourceUrl,
            breadcrumb: chunk.breadcrumb,
            position: 0,
            ...(pairedAsFaq ? {} : { faq_fallback: true }),
          }),
        ),
      };
    }
    default:
      throw new IngestError(`unsupported document type ${JSON.stringify(doc.type)}`, {
        permanent: true,
      });
  }
}

function requireStoragePath(doc: DocumentRow): string {
  if (doc.storagePath === null || doc.storagePath.trim() === "") {
    throw new IngestError("document has no stored file (storage_path is empty)", {
      permanent: true,
    });
  }
  return doc.storagePath;
}

function toDesired(chunk: BuiltChunk, metadata: ChunkMetadata): DesiredChunk {
  return { ...chunk, contentHash: contentHashOf(chunk.content), metadata };
}

/* --------------------------------------------------------------- helpers */

async function setDocumentStatus(
  tenantId: string,
  documentId: string,
  patch: Partial<{
    status: string;
    error: string | null;
    lastSyncedAt: Date;
    title: string;
  }>,
): Promise<void> {
  await withTenant(tenantId, async (tx) => {
    const { and, eq } = drizzleOperators(tx);
    await tx
      .update(documents)
      .set(patch)
      .where(and(eq(documents.id, documentId), eq(documents.tenantId, tenantId)));
  });
}

interface ExistingChunk {
  id: string;
  contentHash: string;
}

async function readExistingChunks(
  tx: TenantTx,
  tenantId: string,
  documentId: string,
): Promise<ExistingChunk[]> {
  const { and, eq } = drizzleOperators(tx);
  return tx
    .select({ id: chunksTable.id, contentHash: chunksTable.contentHash })
    .from(chunksTable)
    .where(and(eq(chunksTable.documentId, documentId), eq(chunksTable.tenantId, tenantId)));
}

/**
 * Apply the hash diff inside ONE withTenant transaction. Embeddings arrive
 * pre-computed (keyed by content hash) — no network in here.
 */
export async function applyChunkDiff(
  tenantId: string,
  documentId: string,
  desired: DesiredChunk[],
  embeddingByHash: Map<string, number[]>,
): Promise<{ inserted: number; kept: number; deleted: number; missedRace: number }> {
  return withTenant(tenantId, async (tx) => {
    const { and, eq, inArray, sql } = drizzleOperators(tx);
    const existing = await readExistingChunks(tx, tenantId, documentId);

    // One existing row may be claimed per desired hash; surplus duplicate
    // rows (historical) and vanished hashes get deleted.
    const claimable = new Map<string, string[]>();
    for (const row of existing) {
      const list = claimable.get(row.contentHash);
      if (list) list.push(row.id);
      else claimable.set(row.contentHash, [row.id]);
    }

    const keptIds: { id: string; chunk: DesiredChunk }[] = [];
    const toInsert: DesiredChunk[] = [];
    let missedRace = 0;
    for (const chunk of desired) {
      const ids = claimable.get(chunk.contentHash);
      const id = ids?.shift();
      if (id !== undefined) {
        keptIds.push({ id, chunk });
      } else if (embeddingByHash.has(chunk.contentHash)) {
        toInsert.push(chunk);
      } else {
        // Hash existed at diff time but a concurrent writer deleted it before
        // this transaction — no embedding on hand; the next re-sync heals it.
        missedRace++;
      }
    }
    const toDelete = [...claimable.values()].flat();

    if (toDelete.length > 0) {
      await tx
        .delete(chunksTable)
        .where(
          and(
            inArray(chunksTable.id, toDelete),
            eq(chunksTable.documentId, documentId),
            eq(chunksTable.tenantId, tenantId),
          ),
        );
    }

    for (let i = 0; i < toInsert.length; i += INSERT_BATCH_ROWS) {
      const batch = toInsert.slice(i, i + INSERT_BATCH_ROWS);
      await tx.insert(chunksTable).values(
        batch.map((chunk) => ({
          documentId,
          tenantId,
          content: chunk.content,
          contentHash: chunk.contentHash,
          tokenCount: chunk.tokenCount,
          // embeddingByHash coverage proven by the branch above.
          embedding: sql`${toVec(embeddingByHash.get(chunk.contentHash) as number[])}::vector`,
          metadata: chunk.metadata,
        })),
      );
    }

    // Kept rows: embedding + content stay (hash-identical); refresh the
    // bookkeeping columns so position/breadcrumb drift doesn't go stale.
    for (const { id, chunk } of keptIds) {
      await tx
        .update(chunksTable)
        .set({ tokenCount: chunk.tokenCount, metadata: chunk.metadata })
        .where(and(eq(chunksTable.id, id), eq(chunksTable.tenantId, tenantId)));
    }

    return {
      inserted: toInsert.length,
      kept: keptIds.length,
      deleted: toDelete.length,
      missedRace,
    };
  });
}

function toHint(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return message.length > ERROR_HINT_MAX ? `${message.slice(0, ERROR_HINT_MAX - 1)}…` : message;
}

/* ------------------------------------------------------------------ main */

export async function ingestDocument(
  tenantId: string,
  documentId: string,
  deps: IngestDeps = {},
): Promise<IngestResult> {
  idSchema.parse(tenantId);
  idSchema.parse(documentId);

  const doc = await withTenant(tenantId, (tx) =>
    tx.query.documents.findFirst({
      where: (d, { and, eq }) => and(eq(d.id, documentId), eq(d.tenantId, tenantId)),
    }),
  );
  const zero = { total: 0, inserted: 0, kept: 0, deleted: 0 };
  if (doc === undefined) {
    // Deleted between enqueue and run — a no-op, not a retryable failure.
    return { documentId, status: "skipped", error: "document not found", chunks: zero, embedded: 0 };
  }
  if (doc.type === "catalog") {
    // The synthetic pointer-chunk document is owned by the catalog write path
    // (pointer.ts) — never crawled/fetched.
    return { documentId, status: "skipped", error: "catalog documents are not ingested", chunks: zero, embedded: 0 };
  }

  await setDocumentStatus(tenantId, documentId, { status: "syncing", error: null });

  let fetched: FetchedContent;
  let embeddingByHash: Map<string, number[]>;
  let desired: DesiredChunk[];
  let embedded = 0;
  try {
    // 1. fetch + chunk (network/file I/O — outside any transaction).
    fetched = await fetchAndChunk(doc, deps);

    // Dedupe by hash: identical chunks (repeated boilerplate paragraphs)
    // collapse to one row, keeping first occurrence order; then assign
    // positions over the final list.
    const byHash = new Map<string, DesiredChunk>();
    for (const chunk of fetched.desired) {
      if (!byHash.has(chunk.contentHash)) byHash.set(chunk.contentHash, chunk);
    }
    desired = [...byHash.values()].map((chunk, position) => ({
      ...chunk,
      metadata: { ...chunk.metadata, position },
    }));
    if (desired.length === 0) {
      throw new IngestError("document has no extractable text content", { permanent: true });
    }

    // 2. diff read — which hashes are genuinely new?
    const existing = await withTenant(tenantId, (tx) =>
      readExistingChunks(tx, tenantId, documentId),
    );
    const existingHashes = new Set(existing.map((row) => row.contentHash));
    const toEmbed = desired.filter((chunk) => !existingHashes.has(chunk.contentHash));

    // 3. embed ONLY new content (network — outside any transaction).
    embeddingByHash = new Map();
    if (toEmbed.length > 0) {
      const client = deps.embeddingClient ?? getEmbeddingClient();
      const vectors = await client.embedBatch(toEmbed.map((chunk) => chunk.content));
      toEmbed.forEach((chunk, i) => {
        embeddingByHash.set(chunk.contentHash, vectors[i] as number[]);
      });
      embedded = toEmbed.length;
    }
  } catch (err) {
    await setDocumentStatus(tenantId, documentId, { status: "failed", error: toHint(err) });
    if (err instanceof IngestError && err.permanent) {
      // Retrying cannot fix this input — surface via document.error, succeed the job.
      return { documentId, status: "failed", error: err.message, chunks: zero, embedded: 0 };
    }
    throw err; // transient — let the queue's retry policy (§14.5) run.
  }

  // 4. store — the whole diff write is one transaction; the status flip is
  // its own small one (if it loses a race the doc stays 'syncing' and the
  // retry converges — the diff itself is idempotent by hash).
  try {
    const diff = await applyChunkDiff(tenantId, documentId, desired, embeddingByHash);
    await setDocumentStatus(tenantId, documentId, {
      status: "synced",
      error: null,
      lastSyncedAt: new Date(),
      ...(doc.title === null && fetched.discoveredTitle !== undefined
        ? { title: fetched.discoveredTitle }
        : {}),
    });
    return {
      documentId,
      status: "synced",
      chunks: {
        total: desired.length,
        inserted: diff.inserted,
        kept: diff.kept,
        deleted: diff.deleted,
      },
      embedded,
      ...(fetched.crawl !== undefined ? { crawl: fetched.crawl } : {}),
    };
  } catch (err) {
    await setDocumentStatus(tenantId, documentId, { status: "failed", error: toHint(err) });
    throw err;
  }
}
