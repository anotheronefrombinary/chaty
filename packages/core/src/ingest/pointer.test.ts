/**
 * Product pointer chunk tests (SPEC §7.1) — DB-backed with a throwaway
 * tenant. Covers:
 *  - the pointer text format ("Name — category — one-line description — url",
 *    price/stock NEVER present);
 *  - the product-service hook wiring: createProduct / updateProduct /
 *    deactivateProduct own the chunk's lifecycle end to end;
 *  - the content-hash skip (unchanged pointer → zero embedding calls);
 *  - the full-reconcile repair path (no productIds argument).
 */
import { chunks as chunksTable, closePools, documents, getAppDb, tenants, withTenant } from "@chaty/db";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createFakeEmbeddingClient, type EmbeddingClient } from "../embeddings/index";
import { drizzleOperators } from "../products/operators";
import { createProduct, deactivateProduct, updateProduct } from "../products/service";
import {
  CATALOG_DOCUMENT_TITLE,
  oneLineDescription,
  pointerContent,
  upsertProductPointerChunks,
} from "./pointer";

const db = getAppDb();
let tenantId: string;

interface SpyClient {
  client: EmbeddingClient;
  calls: string[][];
}

function spyEmbeddings(): SpyClient {
  const fake = createFakeEmbeddingClient({ model: "spy" });
  const calls: string[][] = [];
  return {
    calls,
    client: {
      provider: "fake",
      model: "spy",
      dims: fake.dims,
      embedBatch: (texts) => {
        calls.push([...texts]);
        return fake.embedBatch(texts);
      },
    },
  };
}

async function getCatalogChunks() {
  return withTenant(tenantId, async (tx) => {
    const catalog = await tx.query.documents.findFirst({
      columns: { id: true },
      where: (d, { and, eq }) => and(eq(d.tenantId, tenantId), eq(d.type, "catalog")),
    });
    if (catalog === undefined) return [];
    const { and, eq } = drizzleOperators(tx);
    return tx
      .select({
        id: chunksTable.id,
        content: chunksTable.content,
        contentHash: chunksTable.contentHash,
        tokenCount: chunksTable.tokenCount,
        metadata: chunksTable.metadata,
      })
      .from(chunksTable)
      .where(and(eq(chunksTable.documentId, catalog.id), eq(chunksTable.tenantId, tenantId)));
  });
}

function chunkForProduct(rows: Awaited<ReturnType<typeof getCatalogChunks>>, productId: string) {
  return rows.filter(
    (r) => (r.metadata as { product_id?: string }).product_id === productId,
  );
}

beforeAll(async () => {
  const suffix = randomUUID();
  const rows = await db
    .insert(tenants)
    .values({
      name: "Pointer Test Shop",
      slug: `pointer-test-${suffix}`,
      publicKey: `pk_test_pointer_${suffix}`,
      settings: { currency: "GEL" },
    })
    .returning({ id: tenants.id });
  tenantId = rows[0]!.id;
});

afterAll(async () => {
  const { eq } = drizzleOperators(db);
  await db.delete(tenants).where(eq(tenants.id, tenantId));
  await closePools();
});

describe("pointer content format (SPEC §7.1)", () => {
  it("joins name — category — one-line description — url; empty segments dropped", () => {
    expect(
      pointerContent({
        id: "x",
        name: "Aurora Lamp",
        category: "Lighting",
        description: "Warm bedside lamp with a linen shade. It dims smoothly.",
        url: "https://shop.example/aurora",
        active: true,
      }),
    ).toBe("Aurora Lamp — Lighting — Warm bedside lamp with a linen shade. — https://shop.example/aurora");
    expect(
      pointerContent({ id: "x", name: "Bare Product", category: null, description: null, url: null, active: true }),
    ).toBe("Bare Product");
  });

  it("one-line description = first sentence, collapsed and capped", () => {
    expect(oneLineDescription("First sentence. Second sentence.")).toBe("First sentence.");
    expect(oneLineDescription("multi\n  line   text")).toBe("multi line text");
    expect(oneLineDescription(null)).toBe("");
    expect(oneLineDescription(`${"x".repeat(500)}.`).length).toBeLessThanOrEqual(200);
  });
});

describe("catalog write path owns the pointer chunk lifecycle", () => {
  let productId: string;

  it("createProduct creates the synthetic catalog document + one pointer chunk (no price/stock)", async () => {
    const product = await createProduct(tenantId, {
      name: "Aurora Lamp",
      category: "Lighting",
      description: "Warm bedside lamp with a linen shade. It dims smoothly.",
      url: "https://shop.example/aurora",
      variants: [{ price: "159.00", stockStatus: "in_stock" }],
    });
    productId = product.id;

    const catalog = await withTenant(tenantId, (tx) =>
      tx.query.documents.findMany({
        where: (d, { and, eq }) => and(eq(d.tenantId, tenantId), eq(d.type, "catalog")),
      }),
    );
    expect(catalog).toHaveLength(1); // created on demand, exactly once
    expect(catalog[0]?.title).toBe(CATALOG_DOCUMENT_TITLE);
    expect(catalog[0]?.status).toBe("synced");

    const rows = chunkForProduct(await getCatalogChunks(), productId);
    expect(rows).toHaveLength(1);
    const chunk = rows[0]!;
    expect(chunk.content).toBe(
      "Aurora Lamp — Lighting — Warm bedside lamp with a linen shade. — https://shop.example/aurora",
    );
    expect(chunk.content).not.toContain("159"); // price NEVER in pointer content
    expect(chunk.content).not.toContain("in_stock");
    expect(chunk.tokenCount).toBeGreaterThan(0);
    expect((chunk.metadata as { source_url?: string }).source_url).toBe("https://shop.example/aurora");
  });

  it("re-sync with unchanged content is a hash-skip: zero embedding calls", async () => {
    const before = chunkForProduct(await getCatalogChunks(), productId)[0]!;
    const spy = spyEmbeddings();
    const result = await upsertProductPointerChunks(tenantId, [productId], {
      embeddingClient: spy.client,
    });
    expect(result).toMatchObject({ inserted: 0, kept: 1, deleted: 0, embedded: 0 });
    expect(spy.calls).toHaveLength(0);
    // the row (and its embedding) is untouched, not rewritten
    expect(chunkForProduct(await getCatalogChunks(), productId)[0]!.id).toBe(before.id);
  });

  it("a price-only update keeps the pointer chunk untouched", async () => {
    const before = chunkForProduct(await getCatalogChunks(), productId)[0]!;
    await updateProduct(tenantId, productId, { variants: [{ price: "179.00" }] });
    const after = chunkForProduct(await getCatalogChunks(), productId);
    expect(after).toHaveLength(1);
    expect(after[0]!.id).toBe(before.id);
    expect(after[0]!.contentHash).toBe(before.contentHash);
  });

  it("updateProduct regenerates the chunk when name changes", async () => {
    const before = chunkForProduct(await getCatalogChunks(), productId)[0]!;
    await updateProduct(tenantId, productId, { name: "Borealis Lamp" });
    const rows = chunkForProduct(await getCatalogChunks(), productId);
    expect(rows).toHaveLength(1); // replaced, never duplicated
    expect(rows[0]!.content).toContain("Borealis Lamp");
    expect(rows[0]!.contentHash).not.toBe(before.contentHash);
  });

  it("deactivateProduct deletes the pointer chunk (dead products must not surface)", async () => {
    await deactivateProduct(tenantId, productId);
    expect(chunkForProduct(await getCatalogChunks(), productId)).toHaveLength(0);
  });
});

describe("full reconcile (no productIds) — repair path", () => {
  it("rebuilds one chunk per active product and prunes strays", async () => {
    const a = await createProduct(tenantId, {
      name: "Nomad Backpack",
      category: "Bags",
      variants: [{ price: "89.00" }],
    });
    const b = await createProduct(tenantId, {
      name: "Trail Bottle",
      category: "Outdoor",
      variants: [{ price: "19.00" }],
    });

    // Sabotage: wipe every catalog chunk behind the hook's back.
    await withTenant(tenantId, async (tx) => {
      const catalog = await tx.query.documents.findFirst({
        columns: { id: true },
        where: (d, { and, eq }) => and(eq(d.tenantId, tenantId), eq(d.type, "catalog")),
      });
      const { and, eq } = drizzleOperators(tx);
      await tx
        .delete(chunksTable)
        .where(and(eq(chunksTable.documentId, catalog!.id), eq(chunksTable.tenantId, tenantId)));
    });
    expect(await getCatalogChunks()).toHaveLength(0);

    const spy = spyEmbeddings();
    const result = await upsertProductPointerChunks(tenantId, undefined, {
      embeddingClient: spy.client,
    });
    expect(result.inserted).toBe(2); // both active products restored (deactivated one stays gone)
    expect(result.embedded).toBe(2);
    expect(spy.calls.flat()).toHaveLength(2);

    const rows = await getCatalogChunks();
    expect(rows).toHaveLength(2);
    const byProduct = new Set(rows.map((r) => (r.metadata as { product_id?: string }).product_id));
    expect(byProduct).toEqual(new Set([a.id, b.id]));

    // catalog document count stays exactly 1 through all of the above
    const catalogDocs = await withTenant(tenantId, (tx) =>
      tx.query.documents.findMany({
        where: (d, { and, eq }) => and(eq(d.tenantId, tenantId), eq(d.type, "catalog")),
      }),
    );
    expect(catalogDocs).toHaveLength(1);
  });
});
