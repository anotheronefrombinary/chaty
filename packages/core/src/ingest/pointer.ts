/**
 * Product pointer chunks (SPEC §7.1): "embed one pointer chunk per product
 * ('Name — category — one-line description — url') so vague conversations can
 * surface products" — while price/stock ALWAYS come from search_products.
 * Pointer content therefore NEVER includes price or stock.
 *
 * The chunks hang off a synthetic per-tenant 'catalog' document (created on
 * demand, status 'synced', never user-listed) and are owned by the catalog
 * write path: createProduct/updateProduct/deactivateProduct call
 * syncProductPointerBestEffort at the end (AFTER their own transaction
 * committed — a nested withTenant would run on a different connection and
 * not see the uncommitted product row).
 *
 * WIRING CHOICE (documented per the week-2 plan): a DIRECT call, not a queue
 * job — embedding ≤1 product per admin write is cheap and synchronous-simple;
 * the content-hash skip makes no-op updates free. Best-effort: a pointer sync
 * failure must never fail the product write that already committed, so the
 * service wrapper logs and swallows. Trade-off flagged: CSV imports go
 * through the same services, so an N-row import performs N small syncs.
 */
import { chunks as chunksTable, documents, products, withTenant } from "@chaty/db";
import { z } from "zod";
import { getEmbeddingClient, toVec, type EmbeddingClient } from "../embeddings/index";
import { estimateTokens } from "../embeddings/tokens";
import { drizzleOperators } from "../products/operators";
import { contentHashOf, normalizeWhitespace } from "./hash";

export const CATALOG_DOCUMENT_TITLE = "Product catalog";
const POINTER_BREADCRUMB = "Catalog";
const DESCRIPTION_MAX_CHARS = 200;

const tenantIdSchema = z.uuid();
const productIdsSchema = z.array(z.uuid()).min(1).optional();

export interface PointerDeps {
  /** Injectable for tests; defaults to the env-configured client. */
  embeddingClient?: EmbeddingClient;
}

export interface PointerSyncResult {
  catalogDocumentId: string;
  inserted: number;
  kept: number;
  deleted: number;
  /** Chunks actually embedded (= inserted; unchanged hashes cost nothing). */
  embedded: number;
}

/** First sentence of the description, whitespace-collapsed, hard-capped. */
export function oneLineDescription(description: string | null): string {
  if (description === null) return "";
  const collapsed = normalizeWhitespace(description);
  const firstSentence = collapsed.split(/(?<=[.!?…])\s+/u)[0] ?? collapsed;
  return firstSentence.length > DESCRIPTION_MAX_CHARS
    ? `${firstSentence.slice(0, DESCRIPTION_MAX_CHARS - 1)}…`
    : firstSentence;
}

interface PointerProduct {
  id: string;
  name: string;
  category: string | null;
  description: string | null;
  url: string | null;
  active: boolean;
}

/** SPEC §7.1 pointer text — price/stock deliberately absent. */
export function pointerContent(product: PointerProduct): string {
  return [
    normalizeWhitespace(product.name),
    normalizeWhitespace(product.category ?? ""),
    oneLineDescription(product.description),
    normalizeWhitespace(product.url ?? ""),
  ]
    .filter((segment) => segment !== "")
    .join(" — ");
}

/**
 * Reconcile pointer chunks with the products table.
 *
 *  - `productIds` given → touch only those products' chunks (the per-write
 *    hook); a listed product that is now inactive/missing loses its chunk.
 *  - `productIds` omitted → full reconcile: one chunk per active product,
 *    stray/stale chunks deleted (backfill / repair path).
 *
 * Same transaction discipline as the pipeline: read state in one withTenant,
 * embed outside any transaction, apply the diff in a second withTenant that
 * re-checks what it deletes/inserts.
 */
export async function upsertProductPointerChunks(
  tenantId: string,
  productIds?: string[],
  deps: PointerDeps = {},
): Promise<PointerSyncResult> {
  tenantIdSchema.parse(tenantId);
  const scopedIds = productIdsSchema.parse(productIds);

  // Read state (+ create the catalog document on demand).
  const state = await withTenant(tenantId, async (tx) => {
    const { and, eq, inArray } = drizzleOperators(tx);

    let catalog = await tx.query.documents.findFirst({
      columns: { id: true },
      where: (d, ops) => ops.and(ops.eq(d.tenantId, tenantId), ops.eq(d.type, "catalog")),
      orderBy: (d, ops) => [ops.asc(d.createdAt), ops.asc(d.id)],
    });
    if (catalog === undefined) {
      const insertedRows = await tx
        .insert(documents)
        .values({
          tenantId,
          type: "catalog",
          title: CATALOG_DOCUMENT_TITLE,
          status: "synced",
        })
        .returning({ id: documents.id });
      const row = insertedRows[0];
      if (row === undefined) {
        throw new Error("upsertProductPointerChunks: catalog document insert returned no row");
      }
      catalog = row;
    }

    const productRows = await tx
      .select({
        id: products.id,
        name: products.name,
        category: products.category,
        description: products.description,
        url: products.url,
        active: products.active,
      })
      .from(products)
      .where(
        scopedIds === undefined
          ? eq(products.tenantId, tenantId)
          : and(eq(products.tenantId, tenantId), inArray(products.id, scopedIds)),
      );

    const chunkRows = await tx
      .select({
        id: chunksTable.id,
        contentHash: chunksTable.contentHash,
        metadata: chunksTable.metadata,
      })
      .from(chunksTable)
      .where(
        and(eq(chunksTable.documentId, catalog.id), eq(chunksTable.tenantId, tenantId)),
      );

    return { catalogId: catalog.id, productRows, chunkRows };
  });

  const productIdOf = (metadata: unknown): string | null => {
    if (typeof metadata !== "object" || metadata === null) return null;
    const value = (metadata as Record<string, unknown>)["product_id"];
    return typeof value === "string" ? value : null;
  };

  // Desired pointer rows: one per ACTIVE product in scope.
  const desired = new Map<string, { content: string; contentHash: string; url: string | null }>();
  for (const product of state.productRows) {
    if (!product.active) continue;
    const content = pointerContent(product);
    if (content === "") continue;
    desired.set(product.id, { content, contentHash: contentHashOf(content), url: product.url });
  }

  // Diff against existing chunks. Outside the per-write scope (`scopedIds`),
  // chunks are left alone unless this is a full reconcile.
  const inScope = (pid: string | null): boolean =>
    scopedIds === undefined || (pid !== null && scopedIds.includes(pid));

  const toDelete: string[] = [];
  const keptByProduct = new Set<string>();
  let kept = 0;
  for (const chunk of state.chunkRows) {
    const pid = productIdOf(chunk.metadata);
    if (!inScope(pid)) continue;
    const want = pid !== null ? desired.get(pid) : undefined;
    if (want !== undefined && want.contentHash === chunk.contentHash && !keptByProduct.has(pid as string)) {
      keptByProduct.add(pid as string);
      kept++;
    } else {
      // changed content, deactivated/deleted product, stray or duplicate row
      toDelete.push(chunk.id);
    }
  }
  const toInsert = [...desired.entries()].filter(([pid]) => !keptByProduct.has(pid));

  // Embed new/changed pointer content — outside any transaction.
  let vectors: number[][] = [];
  if (toInsert.length > 0) {
    const client = deps.embeddingClient ?? getEmbeddingClient();
    vectors = await client.embedBatch(toInsert.map(([, row]) => row.content));
  }

  // Apply the diff.
  if (toDelete.length > 0 || toInsert.length > 0) {
    await withTenant(tenantId, async (tx) => {
      const { and, eq, inArray, sql } = drizzleOperators(tx);
      if (toDelete.length > 0) {
        await tx
          .delete(chunksTable)
          .where(
            and(
              inArray(chunksTable.id, toDelete),
              eq(chunksTable.documentId, state.catalogId),
              eq(chunksTable.tenantId, tenantId),
            ),
          );
      }
      if (toInsert.length > 0) {
        await tx.insert(chunksTable).values(
          toInsert.map(([pid, row], i) => ({
            documentId: state.catalogId,
            tenantId,
            content: row.content,
            contentHash: row.contentHash,
            tokenCount: estimateTokens(row.content),
            embedding: sql`${toVec(vectors[i] as number[])}::vector`,
            metadata: {
              product_id: pid,
              source_url: row.url,
              breadcrumb: POINTER_BREADCRUMB,
            },
          })),
        );
      }
      await tx
        .update(documents)
        .set({ lastSyncedAt: new Date() })
        .where(and(eq(documents.id, state.catalogId), eq(documents.tenantId, tenantId)));
    });
  }

  return {
    catalogDocumentId: state.catalogId,
    inserted: toInsert.length,
    kept,
    deleted: toDelete.length,
    embedded: toInsert.length,
  };
}

/**
 * The hook the product services call after their transaction commits.
 * Best-effort by design: the product write has already succeeded — a pointer
 * sync failure (embeddings config missing, transient DB error) is logged and
 * swallowed; the weekly full reconcile / next product write heals the gap.
 */
export async function syncProductPointerBestEffort(
  tenantId: string,
  productIds: string[],
  deps: PointerDeps = {},
): Promise<void> {
  try {
    await upsertProductPointerChunks(tenantId, productIds, deps);
  } catch (err) {
    console.error(
      `pointer chunk sync failed for tenant ${tenantId} (products ${productIds.join(", ")}):`,
      err,
    );
  }
}
