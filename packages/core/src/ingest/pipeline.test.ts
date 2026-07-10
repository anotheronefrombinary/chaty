/**
 * ingestDocument end-to-end tests (SPEC §7.1) — DB-backed (throwaway tenant,
 * cleaned via the tenants FK cascade) against:
 *
 *  - a LOCAL fixture site served by node:http (sitemap.xml + robots.txt +
 *    HTML pages, one robots-blocked, one duplicate pair, one non-HTML) for
 *    the url path;
 *  - committed PDF fixtures (fixtures/policy.pdf with a text layer,
 *    fixtures/scanned.pdf without one) for the pdf path;
 *  - temp files under a scratch UPLOADS_DIR for text/faq.
 *
 * The embedding client is a spy over the deterministic fake provider, so
 * "re-ingest unchanged → ZERO embedding calls" is asserted directly on the
 * spend path (SPEC: refreshes cost near zero).
 */
import { chunks as chunksTable, closePools, documents, getAppDb, tenants, withTenant } from "@chaty/db";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createFakeEmbeddingClient, type EmbeddingClient } from "../embeddings/index";
import { drizzleOperators } from "../products/operators";
import { SCANNED_PDF_HINT } from "./fetchers";
import { ingestDocument } from "./pipeline";

const FIXTURES_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");

/* ----------------------------------------------------------- test helpers */

interface SpyClient {
  client: EmbeddingClient;
  calls: string[][];
  embeddedTexts(): string[];
}

function spyEmbeddings(): SpyClient {
  const fake = createFakeEmbeddingClient({ model: "spy" });
  const calls: string[][] = [];
  return {
    calls,
    embeddedTexts: () => calls.flat(),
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

/** Mutable fixture site: html pages + robots.txt + sitemap.xml + a binary. */
interface FixtureSite {
  base: string;
  pages: Map<string, string>;
  server: Server;
}

function htmlPage(title: string, main: string): string {
  return [
    "<!doctype html><html><head>",
    `<title>${title}</title>`,
    "</head><body>",
    '<header><nav><a href="/">Home</a> <a href="/shipping">Shipping</a></nav></header>',
    `<main>${main}</main>`,
    "<footer><p>FOOTERJUNK boilerplate — company fixture footer.</p></footer>",
    "</body></html>",
  ].join("\n");
}

const PROSE =
  "This paragraph carries enough plain narrative text for readability to treat the page as an article worth extracting, " +
  "describing the store, its catalog and its service promises in several full sentences of reasonable length.";

async function startFixtureSite(): Promise<FixtureSite> {
  const pages = new Map<string, string>([
    [
      "/",
      htmlPage(
        "Chaty Fixture Shop",
        `<h1>Chaty Fixture Shop</h1><p>${PROSE}</p>` +
          '<p>See our <a href="/shipping">shipping terms</a>, <a href="/returns">returns policy</a>, ' +
          '<a href="/unlisted">care guide</a>, <a href="/private">internal page</a> and ' +
          '<a href="https://external.example/off-site">a partner site</a>.</p>',
      ),
    ],
    [
      "/shipping",
      htmlPage(
        "Shipping",
        `<h1>Shipping</h1><p>We deliver across Georgia within two to four business days. ${PROSE}</p>` +
          `<h2>Rates</h2><p>Delivery is free for orders above one hundred lari; otherwise a flat courier fee applies. ${PROSE}</p>`,
      ),
    ],
    [
      "/returns",
      htmlPage(
        "Returns",
        `<h1>Returns</h1><p>Items can be returned within fourteen calendar days in original packaging. ${PROSE}</p>`,
      ),
    ],
    [
      "/unlisted",
      htmlPage(
        "Care guide",
        `<h1>Care guide</h1><p>UNLISTEDPAGE — wash dark garments inside out in cold water. ${PROSE}</p>`,
      ),
    ],
    [
      "/private",
      htmlPage("Private", `<h1>Private</h1><p>TOPSECRET internal notes that crawlers must never read. ${PROSE}</p>`),
    ],
    [
      "/dup-a",
      htmlPage("Size chart", `<h1>Size chart</h1><p>DUPLICATECONTENT — measurements for every size we stock. ${PROSE}</p>`),
    ],
    [
      "/dup-b",
      htmlPage("Size chart", `<h1>Size chart</h1><p>DUPLICATECONTENT — measurements for every size we stock. ${PROSE}</p>`),
    ],
  ]);

  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? "/", "http://fixture.local").pathname;
    if (pathname === "/robots.txt") {
      res.setHeader("content-type", "text/plain");
      res.end("User-agent: *\nDisallow: /private\n");
      return;
    }
    if (pathname === "/sitemap.xml") {
      const address = req.headers.host ?? "";
      const urls = ["/", "/shipping", "/returns", "/dup-a", "/dup-b", "/private", "/binary.bin"]
        .map((p) => `<url><loc>http://${address}${p}</loc></url>`)
        .join("");
      res.setHeader("content-type", "application/xml");
      res.end(`<?xml version="1.0" encoding="UTF-8"?><urlset>${urls}</urlset>`);
      return;
    }
    if (pathname === "/binary.bin") {
      res.setHeader("content-type", "application/octet-stream");
      res.end(Buffer.from([0x01, 0x02, 0x03]));
      return;
    }
    const body = pages.get(pathname);
    if (body === undefined) {
      res.statusCode = 404;
      res.end("not found");
      return;
    }
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(body);
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { base: `http://127.0.0.1:${port}`, pages, server };
}

/* ---------------------------------------------------------------- set up */

const db = getAppDb();
let tenantId: string;
let site: FixtureSite;
let scratchUploads: string;

async function insertDocument(values: {
  type: string;
  title?: string | null;
  sourceUrl?: string | null;
  storagePath?: string | null;
}): Promise<string> {
  return withTenant(tenantId, async (tx) => {
    const rows = await tx
      .insert(documents)
      .values({ tenantId, status: "pending", ...values })
      .returning({ id: documents.id });
    return rows[0]!.id;
  });
}

async function getDocument(documentId: string) {
  return withTenant(tenantId, (tx) =>
    tx.query.documents.findFirst({
      where: (d, { and, eq }) => and(eq(d.id, documentId), eq(d.tenantId, tenantId)),
    }),
  );
}

async function getChunks(documentId: string) {
  return withTenant(tenantId, async (tx) => {
    const { and, eq, sql } = drizzleOperators(tx);
    return tx
      .select({
        id: chunksTable.id,
        tenantId: chunksTable.tenantId,
        content: chunksTable.content,
        contentHash: chunksTable.contentHash,
        tokenCount: chunksTable.tokenCount,
        metadata: chunksTable.metadata,
      })
      .from(chunksTable)
      .where(and(eq(chunksTable.documentId, documentId), eq(chunksTable.tenantId, tenantId)))
      // The chunks table has no ordering column (metadata.position is always 0),
      // so a bare SELECT returns rows in arbitrary heap order and the
      // document-order assertions below flake. Order by physical insert order
      // (ctid), which matches the single batched insert = document order here.
      // Test-only: retrieval ranks by score, never chunk order, so production is
      // unaffected.
      .orderBy(sql`ctid`);
  });
}

beforeAll(async () => {
  // The fixture site lives on 127.0.0.1 — the SSRF guard (fetchers.ts) would
  // refuse every fetch. The bypass is honored only outside NODE_ENV=production;
  // ssrf.test.ts pins the guarded behavior itself.
  process.env["INGEST_ALLOW_PRIVATE_TARGETS"] = "1";
  const suffix = randomUUID();
  const rows = await db
    .insert(tenants)
    .values({
      name: "Ingest Pipeline Test Shop",
      slug: `ingest-test-${suffix}`,
      publicKey: `pk_test_ingest_${suffix}`,
      settings: { currency: "GEL" },
    })
    .returning({ id: tenants.id });
  tenantId = rows[0]!.id;
  site = await startFixtureSite();
  scratchUploads = await mkdtemp(path.join(tmpdir(), "chaty-ingest-uploads-"));
});

afterAll(async () => {
  delete process.env["INGEST_ALLOW_PRIVATE_TARGETS"];
  const { eq } = drizzleOperators(db);
  await db.delete(tenants).where(eq(tenants.id, tenantId));
  await closePools();
  await new Promise<void>((resolve, reject) =>
    site.server.close((err) => (err ? reject(err) : resolve())),
  );
  await rm(scratchUploads, { recursive: true, force: true });
});

/* -------------------------------------------------------------- url crawl */

describe("url ingestion — fixture site crawl", () => {
  let documentId: string;

  it("crawls sitemap-first, respects robots, dedupes, chunks and embeds", async () => {
    documentId = await insertDocument({ type: "url", title: null, sourceUrl: `${site.base}/` });
    const spy = spyEmbeddings();
    const result = await ingestDocument(tenantId, documentId, { embeddingClient: spy.client });

    expect(result.status).toBe("synced");
    expect(result.crawl?.usedSitemap).toBe(true);
    expect(result.crawl?.skippedRobots).toBeGreaterThanOrEqual(1);
    expect(result.crawl?.skippedNonHtml).toBe(1);
    expect(result.crawl?.skippedDuplicates).toBe(1);
    expect(result.crawl?.skippedOffScope).toBeGreaterThanOrEqual(1); // external.example
    expect(result.chunks.inserted).toBe(result.chunks.total);
    expect(result.embedded).toBe(result.chunks.inserted);
    expect(spy.embeddedTexts()).toHaveLength(result.embedded);

    const doc = await getDocument(documentId);
    expect(doc?.status).toBe("synced");
    expect(doc?.error).toBeNull();
    expect(doc?.lastSyncedAt).toBeInstanceOf(Date);
    // untitled url document backfilled from the crawled page title
    expect(doc?.title).toBe("Chaty Fixture Shop");

    const rows = await getChunks(documentId);
    expect(rows.length).toBe(result.chunks.total);
    const all = rows.map((r) => r.content).join("\n===\n");
    // every listed page's content arrived …
    expect(all).toContain("two to four business days");
    expect(all).toContain("fourteen calendar days");
    expect(all).toContain("DUPLICATECONTENT");
    // … the link-only page was discovered via BFS off the sitemap pages …
    expect(all).toContain("UNLISTEDPAGE");
    // … robots-disallowed content never entered, boilerplate was stripped,
    // and the duplicate page collapsed to ONE copy.
    expect(all).not.toContain("TOPSECRET");
    expect(all).not.toContain("FOOTERJUNK");
    expect(all.match(/DUPLICATECONTENT/g)).toHaveLength(1);

    const positions = new Set<number>();
    for (const row of rows) {
      expect(row.tenantId).toBe(tenantId);
      expect(row.contentHash).toMatch(/^[0-9a-f]{64}$/);
      expect(row.tokenCount).toBeGreaterThan(0);
      const metadata = row.metadata as { source_url?: string; breadcrumb?: string; position?: number };
      expect(metadata.source_url?.startsWith(site.base)).toBe(true);
      expect(typeof metadata.breadcrumb).toBe("string");
      expect(typeof metadata.position).toBe("number");
      positions.add(metadata.position as number);
    }
    expect(positions.size).toBe(rows.length); // positions are distinct 0..n-1
    // breadcrumb sections from the shipping page survived chunking
    expect(rows.some((r) => (r.metadata as { breadcrumb?: string }).breadcrumb?.includes("Rates"))).toBe(true);
  });

  it("re-ingest with NOTHING changed performs zero embedding calls (SPEC: refreshes cost near zero)", async () => {
    const before = await getChunks(documentId);
    const spy = spyEmbeddings();
    const result = await ingestDocument(tenantId, documentId, { embeddingClient: spy.client });

    expect(result.status).toBe("synced");
    expect(result.embedded).toBe(0);
    expect(spy.calls).toHaveLength(0); // the actual spend path — never called
    expect(result.chunks.inserted).toBe(0);
    expect(result.chunks.deleted).toBe(0);
    expect(result.chunks.kept).toBe(result.chunks.total);

    // kept rows keep their ids (embeddings untouched, not rewritten)
    const after = await getChunks(documentId);
    expect(new Set(after.map((r) => r.id))).toEqual(new Set(before.map((r) => r.id)));
  });

  it("re-ingest after ONE page changed embeds only that page's chunks", async () => {
    const before = await getChunks(documentId);
    const unchangedIds = before
      .filter((r) => !r.content.includes("fourteen calendar days"))
      .map((r) => r.id);

    site.pages.set(
      "/returns",
      htmlPage(
        "Returns",
        `<h1>Returns</h1><p>Items can now be returned within twenty one calendar days in original packaging. ${PROSE}</p>`,
      ),
    );
    const spy = spyEmbeddings();
    const result = await ingestDocument(tenantId, documentId, { embeddingClient: spy.client });

    expect(result.status).toBe("synced");
    expect(result.chunks.inserted).toBeGreaterThanOrEqual(1);
    expect(result.chunks.deleted).toBeGreaterThanOrEqual(1);
    expect(result.embedded).toBe(result.chunks.inserted);
    expect(result.embedded).toBeLessThan(result.chunks.total); // NOT a full re-embed
    // only the changed page's content went to the embedding API
    for (const text of spy.embeddedTexts()) {
      expect(text).toContain("twenty one calendar days");
    }

    const after = await getChunks(documentId);
    const all = after.map((r) => r.content).join("\n");
    expect(all).toContain("twenty one calendar days");
    expect(all).not.toContain("fourteen calendar days");
    // untouched pages kept their exact rows
    const afterIds = new Set(after.map((r) => r.id));
    for (const id of unchangedIds) expect(afterIds.has(id)).toBe(true);
  });

  it("marks a document failed (permanent, job resolves) when nothing is crawlable", async () => {
    const docId = await insertDocument({ type: "url", sourceUrl: `${site.base}/missing/nowhere/` });
    const spy = spyEmbeddings();
    const result = await ingestDocument(tenantId, docId, { embeddingClient: spy.client });

    expect(result.status).toBe("failed"); // returned, NOT thrown — retries can't fix it
    expect(result.error).toContain("no crawlable pages");
    expect(spy.calls).toHaveLength(0);
    const doc = await getDocument(docId);
    expect(doc?.status).toBe("failed");
    expect(doc?.error).toContain("no crawlable pages");
  });
});

/* --------------------------------------------------------------------- pdf */

describe("pdf ingestion — fixtures", () => {
  it("extracts the text layer of a stored PDF and chunks it", async () => {
    const docId = await insertDocument({
      type: "pdf",
      title: "Delivery policy PDF",
      storagePath: "policy.pdf", // relative to UPLOADS_DIR per the storage contract
    });
    const spy = spyEmbeddings();
    const result = await ingestDocument(tenantId, docId, {
      embeddingClient: spy.client,
      env: { UPLOADS_DIR: FIXTURES_DIR },
    });

    expect(result.status).toBe("synced");
    expect(result.chunks.total).toBeGreaterThan(0);
    const rows = await getChunks(docId);
    const all = rows.map((r) => r.content).join("\n");
    expect(all).toContain("Returns are accepted within 14 days");
    expect(all).toContain("Delivery policy PDF"); // breadcrumb prefix from the title
    expect((await getDocument(docId))?.status).toBe("synced");
  });

  it("fails a scanned PDF with the exact SPEC hint and embeds nothing", async () => {
    const docId = await insertDocument({
      type: "pdf",
      title: "Scanned PDF",
      storagePath: "scanned.pdf",
    });
    const spy = spyEmbeddings();
    const result = await ingestDocument(tenantId, docId, {
      embeddingClient: spy.client,
      env: { UPLOADS_DIR: FIXTURES_DIR },
    });

    expect(result.status).toBe("failed");
    expect(result.error).toBe(SCANNED_PDF_HINT);
    expect(spy.calls).toHaveLength(0);
    const doc = await getDocument(docId);
    expect(doc?.status).toBe("failed");
    expect(doc?.error).toBe(SCANNED_PDF_HINT);
    expect(await getChunks(docId)).toHaveLength(0);
  });

  it("rejects a storage path escaping UPLOADS_DIR as a permanent failure", async () => {
    const docId = await insertDocument({
      type: "pdf",
      storagePath: "../../../etc/passwd",
    });
    const result = await ingestDocument(tenantId, docId, {
      embeddingClient: spyEmbeddings().client,
      env: { UPLOADS_DIR: FIXTURES_DIR },
    });
    expect(result.status).toBe("failed");
    expect(result.error).toContain("escapes UPLOADS_DIR");
    expect((await getDocument(docId))?.status).toBe("failed");
  });
});

/* --------------------------------------------------------------- text/faq */

describe("text and faq ingestion — stored raw content", () => {
  it("chunks a stored text document with markdown-ish heading breadcrumbs", async () => {
    const file = path.join(scratchUploads, "guide.txt");
    await writeFile(
      file,
      "# Care\n\nWash dark garments inside out in cold water only.\n\n## Drying\n\nAir dry flat, never tumble dry delicate fabrics.\n",
      "utf8",
    );
    const docId = await insertDocument({ type: "text", title: "Care guide", storagePath: file });
    const result = await ingestDocument(tenantId, docId, {
      embeddingClient: spyEmbeddings().client,
      env: { UPLOADS_DIR: scratchUploads },
    });

    expect(result.status).toBe("synced");
    const rows = await getChunks(docId);
    expect(rows.map((r) => (r.metadata as { breadcrumb?: string }).breadcrumb)).toEqual([
      "Care guide > Care",
      "Care guide > Care > Drying",
    ]);
    expect(rows[0]?.content).toContain("cold water");
  });

  it("faq: one chunk per Q&A pair, no fallback flag", async () => {
    const file = path.join(scratchUploads, "faq.txt");
    await writeFile(
      file,
      [
        "Q: Do you deliver on weekends?",
        "A: Saturday yes, Sunday no.",
        "Q: Which couriers do you use?",
        "A: Local partners in every region.",
        "Q: Can I change my order?",
        "A: Within one hour of placing it.",
      ].join("\n"),
      "utf8",
    );
    const docId = await insertDocument({ type: "faq", title: "Store FAQ", storagePath: file });
    const spy = spyEmbeddings();
    const result = await ingestDocument(tenantId, docId, {
      embeddingClient: spy.client,
      env: { UPLOADS_DIR: scratchUploads },
    });

    expect(result.status).toBe("synced");
    expect(result.chunks.total).toBe(3);
    const rows = await getChunks(docId);
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(row.content).toMatch(/Q: .+\nA: .+/);
      expect((row.metadata as { faq_fallback?: boolean }).faq_fallback).toBeUndefined();
    }
  });

  it("faq without pair structure falls back to text chunking, flagged in metadata", async () => {
    const file = path.join(scratchUploads, "not-faq.txt");
    await writeFile(file, "Just a paragraph of prose with no question and answer structure at all.", "utf8");
    const docId = await insertDocument({ type: "faq", title: "Loose notes", storagePath: file });
    const result = await ingestDocument(tenantId, docId, {
      embeddingClient: spyEmbeddings().client,
      env: { UPLOADS_DIR: scratchUploads },
    });

    expect(result.status).toBe("synced");
    const rows = await getChunks(docId);
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect((row.metadata as { faq_fallback?: boolean }).faq_fallback).toBe(true);
    }
  });
});

/* -------------------------------------------------------------- edge cases */

describe("edge cases", () => {
  it("skips a document deleted between enqueue and run", async () => {
    const result = await ingestDocument(tenantId, randomUUID(), {
      embeddingClient: spyEmbeddings().client,
    });
    expect(result.status).toBe("skipped");
    expect(result.error).toBe("document not found");
  });

  it("never ingests the synthetic catalog document (owned by the pointer path)", async () => {
    const docId = await insertDocument({ type: "catalog", title: "Product catalog" });
    const result = await ingestDocument(tenantId, docId, {
      embeddingClient: spyEmbeddings().client,
    });
    expect(result.status).toBe("skipped");
    expect(result.error).toContain("catalog");
  });
});
