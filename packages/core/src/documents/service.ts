/**
 * Documents domain service (SPEC §7.1 sources, §15.2 Knowledge page) — the
 * ONE write path for the `documents` table's user-facing types.
 *
 * Contracts enforced here:
 *  - every non-url document persists its raw content to
 *    UPLOADS_DIR/<tenantId>/<docId>.<txt|pdf> and records the ABSOLUTE path
 *    in storage_path — the ingest worker reads raw bytes from there;
 *  - rows are created status='pending' and an ingest job {tenantId,
 *    documentId} is enqueued AFTER the insert transaction commits (a job
 *    must never race its own document row);
 *  - the synthetic 'catalog' document (SPEC §7.1) is invisible here: never
 *    listed, never refreshable, never deletable — it belongs to the catalog
 *    write path;
 *  - cross-tenant/unknown/catalog ids all resolve to null so routes answer a
 *    uniform 404 (RLS already makes foreign rows read as nonexistent).
 *
 * Every function opens its own withTenant transaction (SPEC §3 item 2) and
 * keeps hand-written tenant_id predicates as belt-and-suspenders (rule 4).
 */
import { chunks, documents, withTenant } from "@chaty/db";
import { z } from "zod";
import { CoreError } from "../products/errors";
import { drizzleOperators } from "../products/operators";
import { sendJob, type IngestJobPayload } from "../queue";
import {
  createDocumentInputSchema,
  MAX_TITLE_CHARS,
  type ParsedCreateDocumentInput,
} from "./schemas";
import {
  documentStoragePath,
  removeDocumentFile,
  writeDocumentFile,
  type StorageExtension,
} from "./storage";

export type DocumentRecord = typeof documents.$inferSelect;

export interface DocumentWithChunkCount extends DocumentRecord {
  chunkCount: number;
}

/**
 * Injectable enqueue seam: defaults to the real pg-boss producer; tests pass
 * a spy so service suites never write into the live queue.
 */
export type EnqueueIngest = (payload: IngestJobPayload) => Promise<unknown>;

export interface DocumentServiceDeps {
  enqueueIngest?: EnqueueIngest;
}

const defaultEnqueue: EnqueueIngest = (payload) => sendJob("ingest", payload);

/** Failure hint stored on the row when the job queue is unreachable. */
export const ENQUEUE_FAILED_ERROR =
  "Could not queue processing — press Refresh to retry.";

const uuidSchema = z.uuid();

/** Non-uuid ids can never exist — treat as not found (404), never a 500. */
function isUuid(value: string): boolean {
  return uuidSchema.safeParse(value).success;
}

/** "https://shop.ge/help/delivery/" → "shop.ge/help/delivery". */
function titleFromUrl(sourceUrl: string): string {
  const parsed = new URL(sourceUrl);
  let pathname = parsed.pathname.replace(/\/+$/, "");
  try {
    pathname = decodeURIComponent(pathname);
  } catch {
    // malformed percent-encoding — keep the raw path
  }
  return `${parsed.hostname}${pathname}`.slice(0, MAX_TITLE_CHARS);
}

function storageExtension(
  type: ParsedCreateDocumentInput["type"],
): StorageExtension {
  return type === "pdf" ? "pdf" : "txt";
}

/**
 * Best-effort "mark failed" used when enqueueing dies after commit: the row
 * must not sit 'pending' forever with no job behind it. Failures here are
 * swallowed — the original enqueue error is the one worth surfacing.
 */
async function markEnqueueFailed(
  tenantId: string,
  documentId: string,
): Promise<void> {
  try {
    await withTenant(tenantId, async (tx) => {
      const { and, eq } = drizzleOperators(tx);
      await tx
        .update(documents)
        .set({ status: "failed", error: ENQUEUE_FAILED_ERROR })
        .where(
          and(eq(documents.id, documentId), eq(documents.tenantId, tenantId)),
        );
    });
  } catch (markError) {
    console.error(
      `documents: could not mark ${documentId} as failed after enqueue error:`,
      markError,
    );
  }
}

/**
 * Create a document and enqueue its ingest job.
 *
 *  - url        → row only (the crawler fetches);
 *  - text | faq → raw content persisted to <docId>.txt, storage_path set;
 *  - pdf        → caller passes the raw bytes (≤15 MB, %PDF- verified by the
 *                 schema), persisted to <docId>.pdf.
 *
 * The docId in the storage path is the server-generated row uuid — client
 * file names never reach the filesystem.
 */
export async function createDocument(
  tenantId: string,
  rawInput: unknown,
  deps: DocumentServiceDeps = {},
): Promise<DocumentWithChunkCount> {
  const input = createDocumentInputSchema.parse(rawInput);
  const enqueue = deps.enqueueIngest ?? defaultEnqueue;

  const doc = await withTenant(tenantId, async (tx) => {
    const { and, eq } = drizzleOperators(tx);

    if (input.type === "url") {
      const [row] = await tx
        .insert(documents)
        .values({
          tenantId,
          type: "url",
          title: input.title ?? titleFromUrl(input.sourceUrl),
          sourceUrl: input.sourceUrl,
          status: "pending",
        })
        .returning();
      if (!row) {
        throw new CoreError(
          "validation",
          "createDocument: insert returned no row",
        );
      }
      return row;
    }

    // Storage-backed types: insert first so the storage file name is the
    // server-generated row uuid, then persist, then stamp storage_path —
    // all in one transaction. If anything after the file write throws, the
    // row rolls back and the orphan file is removed below.
    const [row] = await tx
      .insert(documents)
      .values({
        tenantId,
        type: input.type,
        title: input.title,
        status: "pending",
      })
      .returning();
    if (!row) {
      throw new CoreError(
        "validation",
        "createDocument: insert returned no row",
      );
    }

    const storagePath = documentStoragePath(
      tenantId,
      row.id,
      storageExtension(input.type),
    );
    await writeDocumentFile(
      storagePath,
      input.type === "pdf" ? input.data : input.content,
    );
    try {
      const [updated] = await tx
        .update(documents)
        .set({ storagePath })
        .where(
          and(eq(documents.id, row.id), eq(documents.tenantId, tenantId)),
        )
        .returning();
      if (!updated) {
        throw new CoreError(
          "not_found",
          "createDocument: row vanished mid-transaction",
        );
      }
      return updated;
    } catch (error) {
      // Roll the file back with the transaction.
      await removeDocumentFile(storagePath).catch(() => undefined);
      throw error;
    }
  });

  try {
    await enqueue({ tenantId, documentId: doc.id });
  } catch (error) {
    await markEnqueueFailed(tenantId, doc.id);
    throw error;
  }

  return { ...doc, chunkCount: 0 };
}

/**
 * All user-facing documents for the tenant with their chunk counts
 * (LEFT JOIN + GROUP BY on the documents PK), newest first. The synthetic
 * 'catalog' document is excluded — SPEC §7.1: never listed as user content.
 */
export async function listDocuments(
  tenantId: string,
): Promise<DocumentWithChunkCount[]> {
  return withTenant(tenantId, async (tx) => {
    const { and, eq, ne, sql } = drizzleOperators(tx);
    const rows = await tx
      .select({
        doc: documents,
        chunkCount: sql<number>`count(${chunks.id})::int`,
      })
      .from(documents)
      .leftJoin(
        chunks,
        and(
          eq(chunks.documentId, documents.id),
          eq(chunks.tenantId, tenantId),
        ),
      )
      .where(
        and(eq(documents.tenantId, tenantId), ne(documents.type, "catalog")),
      )
      .groupBy(documents.id)
      .orderBy(sql`${documents.createdAt} desc, ${documents.id} asc`);
    return rows.map((row) => ({ ...row.doc, chunkCount: row.chunkCount }));
  });
}

/**
 * Manual "Refresh" (SPEC §7.1): reset to pending, clear the failure hint,
 * re-enqueue the ingest job. Unchanged chunks are skipped by content hash in
 * the pipeline, so refreshes cost near zero. Returns null for unknown,
 * foreign, or catalog ids alike (uniform 404).
 */
export async function refreshDocument(
  tenantId: string,
  documentId: string,
  deps: DocumentServiceDeps = {},
): Promise<DocumentRecord | null> {
  if (!isUuid(documentId)) return null;
  const enqueue = deps.enqueueIngest ?? defaultEnqueue;

  const updated = await withTenant(tenantId, async (tx) => {
    const { and, eq, ne } = drizzleOperators(tx);
    const [row] = await tx
      .update(documents)
      .set({ status: "pending", error: null })
      .where(
        and(
          eq(documents.id, documentId),
          eq(documents.tenantId, tenantId),
          ne(documents.type, "catalog"),
        ),
      )
      .returning();
    return row ?? null;
  });
  if (!updated) return null;

  try {
    await enqueue({ tenantId, documentId: updated.id });
  } catch (error) {
    await markEnqueueFailed(tenantId, updated.id);
    throw error;
  }
  return updated;
}

/**
 * Hard delete: row (chunks cascade via their document_id FK) + storage file.
 * The file is removed after commit — a failed unlink leaves only a stray
 * file inside UPLOADS_DIR, never a dangling row; it is logged, not surfaced.
 * Returns null for unknown, foreign, or catalog ids alike (uniform 404).
 */
export async function deleteDocument(
  tenantId: string,
  documentId: string,
): Promise<{ id: string } | null> {
  if (!isUuid(documentId)) return null;

  const deleted = await withTenant(tenantId, async (tx) => {
    const { and, eq, ne } = drizzleOperators(tx);
    const [row] = await tx
      .delete(documents)
      .where(
        and(
          eq(documents.id, documentId),
          eq(documents.tenantId, tenantId),
          ne(documents.type, "catalog"),
        ),
      )
      .returning({ id: documents.id, storagePath: documents.storagePath });
    return row ?? null;
  });
  if (!deleted) return null;

  try {
    await removeDocumentFile(deleted.storagePath);
  } catch (error) {
    console.error(
      `documents: deleted row ${deleted.id} but could not remove its storage file:`,
      error,
    );
  }
  return { id: deleted.id };
}
