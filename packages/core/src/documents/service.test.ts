/**
 * DB-backed documents service tests — run against the dev database
 * (DATABASE_URL from /var/chaty/.env, RLS-bound chaty_app role) with
 * throwaway tenants, and against a throwaway UPLOADS_DIR so the real uploads
 * tree is never touched. The ingest enqueue is injected as a spy — these
 * suites must never write into the live pg-boss queue.
 */
import { chunks, closePools, documents, getAppDb, tenants, withTenant } from "@chaty/db";
import { randomUUID } from "node:crypto";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { drizzleOperators } from "../products/operators";
import type { IngestJobPayload } from "../queue";
import {
  createDocument,
  deleteDocument,
  ENQUEUE_FAILED_ERROR,
  listDocuments,
  refreshDocument,
} from "./service";
import { documentStoragePath, removeDocumentFile } from "./storage";

const db = getAppDb();
let tenantId: string;
/** Second tenant for cross-tenant 404 probes. */
let otherTenantId: string;
let uploadsDir: string;
let originalUploadsDir: string | undefined;

/** Enqueue spy — records payloads instead of touching pg-boss. */
let enqueued: IngestJobPayload[] = [];
const enqueueSpy = async (payload: IngestJobPayload): Promise<void> => {
  enqueued.push(payload);
};
const enqueueBoom = async (): Promise<void> => {
  throw new Error("queue is down");
};
const deps = { enqueueIngest: enqueueSpy };

async function fileExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

beforeAll(async () => {
  originalUploadsDir = process.env["UPLOADS_DIR"];
  uploadsDir = await mkdtemp(path.join(os.tmpdir(), "chaty-docs-test-"));
  process.env["UPLOADS_DIR"] = uploadsDir;

  const suffix = randomUUID();
  const rows = await db
    .insert(tenants)
    .values([
      {
        name: "Documents Test Shop",
        slug: `core-docs-test-${suffix}`,
        publicKey: `pk_test_core_docs_${suffix}`,
        settings: { currency: "GEL" },
      },
      {
        name: "Documents Foreign Tenant",
        slug: `core-docs-foreign-${suffix}`,
        publicKey: `pk_test_core_docs_f_${suffix}`,
        settings: {},
      },
    ])
    .returning({ id: tenants.id });
  tenantId = rows[0]!.id;
  otherTenantId = rows[1]!.id;
});

afterAll(async () => {
  const { inArray } = drizzleOperators(db);
  await db
    .delete(tenants)
    .where(inArray(tenants.id, [tenantId, otherTenantId].filter(Boolean)));
  await closePools();
  await rm(uploadsDir, { recursive: true, force: true });
  if (originalUploadsDir === undefined) delete process.env["UPLOADS_DIR"];
  else process.env["UPLOADS_DIR"] = originalUploadsDir;
});

afterEach(() => {
  enqueued = [];
});

/** Minimal valid PDF bytes: the %PDF- magic plus some body. */
function pdfBytes(size = 64): Buffer {
  const buf = Buffer.alloc(size, 0x20);
  buf.write("%PDF-1.4\n", 0, "ascii");
  return buf;
}

describe("createDocument", () => {
  it("url: derives the title from the URL, keeps source_url, no storage file, enqueues {tenantId, documentId}", async () => {
    const doc = await createDocument(
      tenantId,
      { type: "url", sourceUrl: "https://example.com/help/delivery/" },
      deps,
    );
    expect(doc.type).toBe("url");
    expect(doc.title).toBe("example.com/help/delivery");
    expect(doc.sourceUrl).toBe("https://example.com/help/delivery/");
    expect(doc.status).toBe("pending");
    expect(doc.storagePath).toBeNull();
    expect(doc.chunkCount).toBe(0);
    expect(enqueued).toEqual([{ tenantId, documentId: doc.id }]);
  });

  it("url: explicit title wins; non-http(s) and garbage URLs are rejected at the boundary", async () => {
    const doc = await createDocument(
      tenantId,
      { type: "url", sourceUrl: "http://example.com", title: "Homepage" },
      deps,
    );
    expect(doc.title).toBe("Homepage");

    for (const sourceUrl of [
      "ftp://example.com/file",
      "javascript:alert(1)",
      "file:///etc/passwd",
      "not a url at all",
    ]) {
      await expect(
        createDocument(tenantId, { type: "url", sourceUrl }, deps),
      ).rejects.toThrowError(); // ZodError
    }
    expect(enqueued).toHaveLength(1); // only the valid one
  });

  it("text: persists raw content to UPLOADS_DIR/<tenantId>/<docId>.txt and stamps storage_path", async () => {
    const content = "Delivery takes 2-4 days.\nReturns within 14 days.";
    const doc = await createDocument(
      tenantId,
      { type: "text", title: "Store policies", content },
      deps,
    );
    expect(doc.status).toBe("pending");
    expect(doc.storagePath).toBe(
      documentStoragePath(tenantId, doc.id, "txt"),
    );
    expect(doc.storagePath).toContain(uploadsDir);
    await expect(readFile(doc.storagePath!, "utf8")).resolves.toBe(content);
    expect(enqueued).toEqual([{ tenantId, documentId: doc.id }]);
  });

  it("faq: persisted as .txt exactly like text", async () => {
    const content = "Q: Do you ship to Batumi?\nA: Yes, 5 GEL.";
    const doc = await createDocument(
      tenantId,
      { type: "faq", title: "Shipping FAQ", content },
      deps,
    );
    expect(doc.type).toBe("faq");
    expect(doc.storagePath).toBe(
      documentStoragePath(tenantId, doc.id, "txt"),
    );
    await expect(readFile(doc.storagePath!, "utf8")).resolves.toBe(content);
  });

  it("pdf: persists the buffer to <docId>.pdf; rejects >15MB and non-PDF bytes", async () => {
    const data = pdfBytes();
    const doc = await createDocument(
      tenantId,
      { type: "pdf", title: "Catalog 2026", data },
      deps,
    );
    expect(doc.type).toBe("pdf");
    expect(doc.storagePath).toBe(
      documentStoragePath(tenantId, doc.id, "pdf"),
    );
    const stored = await readFile(doc.storagePath!);
    expect(Buffer.compare(stored, data)).toBe(0);

    // one byte over the 15 MB cap
    await expect(
      createDocument(
        tenantId,
        { type: "pdf", title: "Huge", data: pdfBytes(15 * 1024 * 1024 + 1) },
        deps,
      ),
    ).rejects.toThrowError(/15 MB/);

    // right size, wrong magic
    await expect(
      createDocument(
        tenantId,
        { type: "pdf", title: "Fake", data: Buffer.from("MZ not a pdf") },
        deps,
      ),
    ).rejects.toThrowError(/%PDF-/);
  });

  it("marks the row failed (with a refresh hint) when enqueueing dies, and rethrows", async () => {
    const title = `Enqueue Failure ${randomUUID()}`;
    await expect(
      createDocument(
        tenantId,
        { type: "text", title, content: "hello" },
        { enqueueIngest: enqueueBoom },
      ),
    ).rejects.toThrowError("queue is down");

    const failed = (await listDocuments(tenantId)).find(
      (d) => d.title === title,
    );
    expect(failed).toBeDefined();
    expect(failed!.status).toBe("failed");
    expect(failed!.error).toBe(ENQUEUE_FAILED_ERROR);
    // the storage file survives — Refresh re-ingests from it
    await expect(fileExists(failed!.storagePath!)).resolves.toBe(true);
  });
});

describe("listDocuments", () => {
  it("returns chunk counts per document and excludes the synthetic catalog document", async () => {
    const doc = await createDocument(
      tenantId,
      { type: "text", title: `Chunked ${randomUUID()}`, content: "abc" },
      deps,
    );
    let catalogId = "";
    await withTenant(tenantId, async (tx) => {
      await tx.insert(chunks).values(
        ["one", "two", "three"].map((content) => ({
          documentId: doc.id,
          tenantId,
          content,
          contentHash: `hash-${content}-${doc.id}`,
        })),
      );
      const [catalog] = await tx
        .insert(documents)
        .values({ tenantId, type: "catalog", title: "catalog", status: "synced" })
        .returning({ id: documents.id });
      catalogId = catalog!.id;
    });

    const list = await listDocuments(tenantId);
    expect(list.find((d) => d.id === doc.id)?.chunkCount).toBe(3);
    expect(list.some((d) => d.id === catalogId)).toBe(false);
    expect(list.some((d) => d.type === "catalog")).toBe(false);
    // docs created in earlier tests have zero chunks
    expect(list.some((d) => d.chunkCount === 0)).toBe(true);
  });

  it("is tenant-scoped: the foreign tenant sees none of these documents", async () => {
    const foreignList = await listDocuments(otherTenantId);
    expect(foreignList).toEqual([]);
  });
});

describe("refreshDocument", () => {
  it("resets a failed document to pending, clears the error, and re-enqueues", async () => {
    const doc = await createDocument(
      tenantId,
      { type: "url", sourceUrl: "https://example.com/refresh-me" },
      deps,
    );
    await withTenant(tenantId, async (tx) => {
      const { and, eq } = drizzleOperators(tx);
      await tx
        .update(documents)
        .set({ status: "failed", error: "crawl blew up" })
        .where(and(eq(documents.id, doc.id), eq(documents.tenantId, tenantId)));
    });
    enqueued = [];

    const refreshed = await refreshDocument(tenantId, doc.id, deps);
    expect(refreshed).not.toBeNull();
    expect(refreshed!.status).toBe("pending");
    expect(refreshed!.error).toBeNull();
    expect(enqueued).toEqual([{ tenantId, documentId: doc.id }]);
  });

  it("answers null for unknown, non-uuid, foreign, and catalog ids alike", async () => {
    const doc = await createDocument(
      tenantId,
      { type: "url", sourceUrl: "https://example.com/foreign-probe" },
      deps,
    );
    let catalogId = "";
    await withTenant(tenantId, async (tx) => {
      const [catalog] = await tx
        .insert(documents)
        .values({ tenantId, type: "catalog", title: "catalog", status: "synced" })
        .returning({ id: documents.id });
      catalogId = catalog!.id;
    });
    enqueued = [];

    await expect(refreshDocument(tenantId, randomUUID(), deps)).resolves.toBeNull();
    await expect(refreshDocument(tenantId, "not-a-uuid", deps)).resolves.toBeNull();
    // cross-tenant probe: tenant B cannot refresh tenant A's document
    await expect(refreshDocument(otherTenantId, doc.id, deps)).resolves.toBeNull();
    // the synthetic catalog document is not refreshable
    await expect(refreshDocument(tenantId, catalogId, deps)).resolves.toBeNull();
    expect(enqueued).toEqual([]);
  });

  it("marks the row failed when re-enqueueing dies", async () => {
    const doc = await createDocument(
      tenantId,
      { type: "url", sourceUrl: "https://example.com/refresh-fail" },
      deps,
    );
    await expect(
      refreshDocument(tenantId, doc.id, { enqueueIngest: enqueueBoom }),
    ).rejects.toThrowError("queue is down");
    const row = (await listDocuments(tenantId)).find((d) => d.id === doc.id);
    expect(row!.status).toBe("failed");
    expect(row!.error).toBe(ENQUEUE_FAILED_ERROR);
  });
});

describe("deleteDocument", () => {
  it("deletes the row, its chunks (FK cascade), and the storage file", async () => {
    const doc = await createDocument(
      tenantId,
      { type: "text", title: `Doomed ${randomUUID()}`, content: "bye" },
      deps,
    );
    await withTenant(tenantId, async (tx) => {
      await tx.insert(chunks).values({
        documentId: doc.id,
        tenantId,
        content: "chunk",
        contentHash: `hash-${doc.id}`,
      });
    });

    const deleted = await deleteDocument(tenantId, doc.id);
    expect(deleted).toEqual({ id: doc.id });

    const list = await listDocuments(tenantId);
    expect(list.some((d) => d.id === doc.id)).toBe(false);
    await expect(fileExists(doc.storagePath!)).resolves.toBe(false);
    const orphanChunks = await withTenant(tenantId, async (tx) => {
      const { eq } = drizzleOperators(tx);
      return tx.select().from(chunks).where(eq(chunks.documentId, doc.id));
    });
    expect(orphanChunks).toEqual([]);
  });

  it("deletes url documents (no storage file) without complaint", async () => {
    const doc = await createDocument(
      tenantId,
      { type: "url", sourceUrl: "https://example.com/no-file" },
      deps,
    );
    await expect(deleteDocument(tenantId, doc.id)).resolves.toEqual({
      id: doc.id,
    });
  });

  it("answers null for unknown, non-uuid, foreign, and catalog ids alike", async () => {
    const doc = await createDocument(
      tenantId,
      { type: "text", title: `Foreign Delete ${randomUUID()}`, content: "x" },
      deps,
    );
    let catalogId = "";
    await withTenant(tenantId, async (tx) => {
      const [catalog] = await tx
        .insert(documents)
        .values({ tenantId, type: "catalog", title: "catalog", status: "synced" })
        .returning({ id: documents.id });
      catalogId = catalog!.id;
    });

    await expect(deleteDocument(tenantId, randomUUID())).resolves.toBeNull();
    await expect(deleteDocument(tenantId, "1 OR 1=1")).resolves.toBeNull();
    await expect(deleteDocument(otherTenantId, doc.id)).resolves.toBeNull();
    await expect(deleteDocument(tenantId, catalogId)).resolves.toBeNull();
    // the probed document is untouched, file and all
    const survivor = (await listDocuments(tenantId)).find(
      (d) => d.id === doc.id,
    );
    expect(survivor).toBeDefined();
    await expect(fileExists(survivor!.storagePath!)).resolves.toBe(true);
  });
});

describe("storage path traversal probes", () => {
  it("rejects non-uuid path segments — '../' can never reach the filesystem", () => {
    expect(() =>
      documentStoragePath(tenantId, "../../../etc/passwd", "txt"),
    ).toThrowError(/uuid/);
    expect(() =>
      documentStoragePath("../..", randomUUID(), "txt"),
    ).toThrowError(/uuid/);
    expect(() =>
      documentStoragePath(tenantId, `${randomUUID()}/../../x`, "txt"),
    ).toThrowError(/uuid/);
  });

  it("removeDocumentFile refuses any path outside UPLOADS_DIR", async () => {
    await expect(removeDocumentFile("/etc/passwd")).rejects.toThrowError(
      /escapes/,
    );
    await expect(
      removeDocumentFile(path.join(uploadsDir, "..", "escape.txt")),
    ).rejects.toThrowError(/escapes/);
    // in-root path that simply does not exist is fine (force remove)
    await expect(
      removeDocumentFile(path.join(uploadsDir, tenantId, "missing.txt")),
    ).resolves.toBeUndefined();
  });
});
