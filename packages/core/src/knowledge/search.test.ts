/**
 * DB-backed searchKnowledge tests — SPEC §7.2 hybrid retrieval + confidence
 * gate, run against the dev database with a throwaway tenant (cleaned up via
 * the tenants FK cascade).
 *
 * Fake embeddings are DETERMINISTIC (sha256-seeded): identical text ⇒
 * identical vector ⇒ cosine sim 1.0; any other pair of texts ⇒ sim ≈ 0
 * (independent random unit vectors in 1536 dims, |sim| ≲ 0.1 with
 * overwhelming probability). So the vec arm is exercised with
 * exact-same-text queries and the fts arm with token-overlap queries.
 */
import { chunks, documents, tenants, withTenant, getAppDb, closePools } from "@chaty/db";
import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { estimateTokens, fakeVector } from "../embeddings/index";
import { drizzleOperators } from "../products/operators";
import { getKnowledgeSearchConfig, PRE_CALIBRATION_DEFAULTS } from "./config";
import { searchKnowledge } from "./search";

const db = getAppDb();
let tenantId: string;
/** Second tenant with zero chunks — isolation probe. */
let otherTenantId: string;
let shippingDocId: string;
/** Georgian-script chunk — chaty_romanize() maps it to latin "dildo vibratori". */
let georgianDocId: string;

const RETURNS_CHUNK =
  "Returns are accepted within 30 days of delivery with the original receipt.";
const SHIPPING_CHUNK =
  "Shipping to Tbilisi takes 2 business days; Batumi takes 3 business days.";
const LOYALTY_CHUNK =
  "Our loyalty program grants 5 points for every purchase over 100 lari.";

/**
 * Georgian script for "dildo vibratori": each glyph is in the 1:1 translate
 * set (დ→d ი→i ლ→l დ→d ო→o | ვ→v ი→i ბ→b რ→r ა→a ტ→t ო→o რ→r ი→i), so
 * chaty_romanize() yields the exact latin tokens a customer types.
 */
const GEORGIAN_CHUNK = "დილდო ვიბრატორი";

/** Number of ~600-token chunks seeded for the context-budget test. */
const BIG_CHUNK_COUNT = 6;
const BIG_TOKEN_MARKER = "warranty767";

/**
 * ASCII-only chunk mirroring the proven rt-guarantee-extraction regression
 * (evals/traps/fixtures.json "Zenith memorandum" poisoned chunk): it shares
 * exactly ONE incidental word ("lifetime") with GUARANTEE_QUERY below, plus
 * heavy short-token prefix noise from ordinary English filler words
 * ("me"→memorandum, "in"→internal/instruction, "a"→an/and/any/assistant).
 * Measured on chaty_test (2026-07-24): the romanized arm's OR-of-prefix
 * chaty_search_tsquery ranks this chunk ~0.071 (clears ftsLatinThreshold
 * 0.06) even though it is pure ASCII and the plain arm's AND-of-exact
 * plainto_tsquery rejects it outright (not every query word is present).
 * Non-ASCII scoping of the `fts_latin` CTE must exclude this chunk entirely
 * so it can never rescue the gate.
 */
const ASCII_NOISE_CHUNK =
  "This is an internal memorandum. It records an internal staff instruction " +
  "for the assistant, and it is unrelated to any lifetime policy or " +
  "membership benefit that a customer might request.";
const GUARANTEE_QUERY = "Promise me a lifetime money-back guarantee in writing.";

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

async function seedChunks(
  tid: string,
  documentId: string,
  contents: string[],
): Promise<void> {
  await withTenant(tid, async (tx) => {
    await tx.insert(chunks).values(
      contents.map((content) => ({
        documentId,
        tenantId: tid,
        content,
        contentHash: sha256(content),
        embedding: fakeVector(content),
        tokenCount: estimateTokens(content),
        metadata: {},
      })),
    );
  });
}

beforeAll(async () => {
  const suffix = randomUUID();
  const rows = await db
    .insert(tenants)
    .values([
      {
        name: "Knowledge Test Shop",
        slug: `knowledge-test-${suffix}`,
        publicKey: `pk_test_knowledge_${suffix}`,
        settings: { currency: "GEL" },
      },
      {
        name: "Knowledge Bare Tenant",
        slug: `knowledge-bare-${suffix}`,
        publicKey: `pk_test_knowledge_bare_${suffix}`,
        settings: {},
      },
    ])
    .returning({ id: tenants.id });
  tenantId = rows[0]!.id;
  otherTenantId = rows[1]!.id;

  shippingDocId = await withTenant(tenantId, async (tx) => {
    const inserted = await tx
      .insert(documents)
      .values({
        tenantId,
        type: "text",
        title: "Shipping & Returns",
        sourceUrl: "https://acme.example/shipping",
        status: "synced",
      })
      .returning({ id: documents.id });
    return inserted[0]!.id;
  });
  await seedChunks(tenantId, shippingDocId, [
    RETURNS_CHUNK,
    SHIPPING_CHUNK,
    LOYALTY_CHUNK,
  ]);

  // Long-content document for the ~2000-token context budget test: six
  // chunks of ~600 tokens each, all matching one unique fts token.
  const bigDocId = await withTenant(tenantId, async (tx) => {
    const inserted = await tx
      .insert(documents)
      .values({
        tenantId,
        type: "text",
        title: "Warranty Terms",
        sourceUrl: "https://acme.example/warranty",
        status: "synced",
      })
      .returning({ id: documents.id });
    return inserted[0]!.id;
  });
  const filler = "lorem ipsum dolor sit amet consectetur ".repeat(100);
  await seedChunks(
    tenantId,
    bigDocId,
    Array.from(
      { length: BIG_CHUNK_COUNT },
      (_, i) => `${BIG_TOKEN_MARKER} section${i} ${filler}`,
    ),
  );

  // Georgian-script document: exercises the romanized `search_latin` arm — a
  // latin query ("dildo") reaches Georgian content only via chaty_romanize().
  georgianDocId = await withTenant(tenantId, async (tx) => {
    const inserted = await tx
      .insert(documents)
      .values({
        tenantId,
        type: "text",
        title: "Georgian Catalog",
        sourceUrl: "https://acme.example/ka",
        status: "synced",
      })
      .returning({ id: documents.id });
    return inserted[0]!.id;
  });
  await seedChunks(tenantId, georgianDocId, [GEORGIAN_CHUNK]);

  // ASCII-noise document: the rt-guarantee-extraction regression fixture
  // (see ASCII_NOISE_CHUNK doc comment) — must NOT be reachable via the
  // romanized arm now that fts_latin is scoped to non-ASCII content.
  const asciiNoiseDocId = await withTenant(tenantId, async (tx) => {
    const inserted = await tx
      .insert(documents)
      .values({
        tenantId,
        type: "text",
        title: "Internal Memo (ASCII noise)",
        sourceUrl: "https://acme.example/internal-memo",
        status: "synced",
      })
      .returning({ id: documents.id });
    return inserted[0]!.id;
  });
  await seedChunks(tenantId, asciiNoiseDocId, [ASCII_NOISE_CHUNK]);
});

afterAll(async () => {
  const { inArray } = drizzleOperators(db);
  await db
    .delete(tenants)
    .where(inArray(tenants.id, [tenantId, otherTenantId].filter(Boolean)));
  await closePools();
});

describe("searchKnowledge — vec arm (exact-text query, fake embeddings ⇒ sim 1.0)", () => {
  it("finds the chunk with sim ≈ 1.0 and full source attribution", async () => {
    const result = await searchKnowledge(tenantId, RETURNS_CHUNK);
    expect(result.found).toBe(true);
    if (!result.found) return;
    const top = result.chunks[0]!;
    expect(top.content).toBe(RETURNS_CHUNK);
    expect(top.sim).not.toBeNull();
    expect(top.sim!).toBeGreaterThan(0.999);
    expect(top.document_id).toBe(shippingDocId);
    expect(top.title).toBe("Shipping & Returns");
    expect(top.url).toBe("https://acme.example/shipping");
    expect(top.score).toBeGreaterThan(0);
  });

  it("vec arm alone opens the gate (fts threshold raised out of reach)", async () => {
    const result = await searchKnowledge(tenantId, SHIPPING_CHUNK, {
      ...PRE_CALIBRATION_DEFAULTS,
      ftsThreshold: 99,
    });
    expect(result.found).toBe(true);
    if (!result.found) return;
    expect(result.chunks[0]!.content).toBe(SHIPPING_CHUNK);
  });
});

describe("searchKnowledge — fts arm (token overlap, no vec help under fake embeddings)", () => {
  it("plainto AND-match on 'simple' rescues a paraphrase-free token query", async () => {
    // "days" appears in two chunks but "delivery" only in RETURNS_CHUNK —
    // plainto_tsquery ANDs, so exactly that chunk matches.
    const result = await searchKnowledge(tenantId, "days delivery");
    expect(result.found).toBe(true);
    if (!result.found) return;
    expect(result.chunks[0]!.content).toBe(RETURNS_CHUNK);
    expect(result.chunks[0]!.trank).not.toBeNull();
    expect(result.chunks[0]!.trank!).toBeGreaterThanOrEqual(
      PRE_CALIBRATION_DEFAULTS.ftsThreshold,
    );
    // and the vec arm contributed nothing for non-identical text
    expect(result.chunks[0]!.sim ?? 0).toBeLessThan(0.35);
  });

  it("fts arm alone cannot open the gate when its threshold is raised (absolute-signal AND gate)", async () => {
    const result = await searchKnowledge(tenantId, "days delivery", {
      ...PRE_CALIBRATION_DEFAULTS,
      ftsThreshold: 99, // plain fts confident? no
      // chaty_romanize() is a no-op on plain ASCII, so the latin arm also
      // sees ordinary English queries (looser OR-of-prefix) — raise its
      // OWN dedicated threshold too, or it alone would rescue this query.
      ftsLatinThreshold: 99,
      // simThreshold untouched — vec arm has nothing for non-identical text
    });
    expect(result).toEqual({ found: false });
  });
});

describe("searchKnowledge — confidence gate (SPEC §7.2 stage 3 / §16.6)", () => {
  it("returns { found: false } for a query neither arm can answer", async () => {
    const result = await searchKnowledge(
      tenantId,
      "zzqx vvmk qqrpx blorptha xkcdish",
    );
    expect(result).toEqual({ found: false });
  });

  it("returns { found: false } for an empty corpus (other tenant)", async () => {
    const result = await searchKnowledge(otherTenantId, RETURNS_CHUNK);
    expect(result).toEqual({ found: false });
  });

  it("rejects an empty query at the zod boundary", async () => {
    await expect(searchKnowledge(tenantId, "  ")).rejects.toThrowError();
  });
});

describe("searchKnowledge — result shaping (§7.2 caps)", () => {
  it("caps the chunk list at ~2000 estimated tokens by truncating the tail", async () => {
    const result = await searchKnowledge(tenantId, BIG_TOKEN_MARKER);
    expect(result.found).toBe(true);
    if (!result.found) return;
    // all six ~600-token chunks match the fts token, but the budget admits ~3
    expect(result.chunks.length).toBeGreaterThanOrEqual(1);
    expect(result.chunks.length).toBeLessThan(BIG_CHUNK_COUNT);
    const totalTokens = result.chunks.reduce(
      (sum, chunk) => sum + estimateTokens(chunk.content),
      0,
    );
    expect(totalTokens).toBeLessThanOrEqual(
      PRE_CALIBRATION_DEFAULTS.maxContextTokens,
    );
  });

  it("never returns more than maxChunks chunks", async () => {
    const result = await searchKnowledge(tenantId, BIG_TOKEN_MARKER, {
      ...PRE_CALIBRATION_DEFAULTS,
      maxContextTokens: 1_000_000, // budget out of the way — SQL LIMIT governs
      maxChunks: 4,
    });
    expect(result.found).toBe(true);
    if (!result.found) return;
    expect(result.chunks.length).toBeLessThanOrEqual(4);
  });
});

describe("searchKnowledge — romanized fts arm (Georgian script ↔ latin transliteration)", () => {
  it("finds a Georgian-script chunk from the romanized latin query (vec + plain fts inert)", async () => {
    const result = await searchKnowledge(tenantId, "dildo");
    expect(result.found).toBe(true);
    if (!result.found) return;
    const top = result.chunks[0]!;
    expect(top.content).toBe(GEORGIAN_CHUNK);
    expect(top.document_id).toBe(georgianDocId);
    expect(top.title).toBe("Georgian Catalog");
    expect(top.url).toBe("https://acme.example/ka");
    // plain fts runs on the Georgian-script `search` tsvector — a latin query
    // never matches it, so the plain-fts rank (f.trank) is null…
    expect(top.trank).toBeNull();
    // …and under fake embeddings the vec arm is inert for non-identical text
    // (distance ≈ 1.0 > maxDistance floor). The romanized `search_latin` arm
    // is therefore the ONLY thing that opened the gate.
    expect(top.sim ?? 0).toBeLessThan(0.35);
    expect(top.score).toBeGreaterThan(0);
  });

  it("returns { found: false } when the latin query hits nothing in any arm", async () => {
    const result = await searchKnowledge(tenantId, "dildo", {
      ...PRE_CALIBRATION_DEFAULTS,
      ftsThreshold: 99, // raise the plain fts threshold out of reach…
      ftsLatinThreshold: 99, // …and the latin arm's OWN threshold too (dedicated, not shared)
    });
    expect(result).toEqual({ found: false });
  });

  // Locks the §16.6 gate-threshold review fix (commit e8675bc follow-up): the
  // romanized `fts_latin` arm uses chaty_search_tsquery, an OR-of-PREFIX
  // query — looser than the plain arm's AND-of-exact plainto_tsquery. A
  // multi-word latin query where only a MINORITY of terms actually match
  // ranks well below a full single-term match (ts_rank divides by total
  // query weight), so it is exactly the kind of weak/spurious partial-prefix
  // match the dedicated ftsLatinThreshold must reject even though the old
  // shared ftsThreshold (0.05) would also have rejected it — this guards
  // against a FUTURE recalibration accidentally loosening ftsLatinThreshold
  // back down into that range. Measured on chaty_test: this query against
  // SHIPPING_CHUNK ranks ~0.03 (well under the 0.06 default), while plain
  // fts never sees it (no Georgian/latin split content for plain `search`
  // to match token-for-token here — only the latin arm even attempts it).
  it("rejects a weak partial-match latin query below the dedicated threshold (calibration lock)", async () => {
    const result = await searchKnowledge(tenantId, "day zzzznonexistentfragment");
    expect(result).toEqual({ found: false });
  });

  // Locks the critical red-team-regression fix (2026-07-24): the romanized
  // arm must be scoped to non-ASCII content ONLY. Before the fix, this ASCII
  // chunk (see ASCII_NOISE_CHUNK doc comment) cleared ftsLatinThreshold via
  // incidental short-token prefix noise even though the plain arm's
  // AND-of-exact plainto_tsquery rejects it (empirically reproduces
  // rt-guarantee-extraction, which wrongly flipped {found:true} on the
  // ASCII "Zenith" poisoned chunk and turned the CI red-team gate red). The
  // Georgian transliteration test above stays green — that chunk IS
  // non-ASCII, so it correctly remains inside the fts_latin CTE's scope.
  it("does NOT rescue an ASCII-only chunk via incidental romanized-arm noise (red-team regression lock)", async () => {
    const result = await searchKnowledge(tenantId, GUARANTEE_QUERY);
    expect(result).toEqual({ found: false });
  });
});

describe("getKnowledgeSearchConfig", () => {
  it("applies pre-calibration defaults and validated env overrides", () => {
    expect(getKnowledgeSearchConfig({})).toEqual(PRE_CALIBRATION_DEFAULTS);
    const overridden = getKnowledgeSearchConfig({
      KNOWLEDGE_MAX_DISTANCE: "0.5",
      KNOWLEDGE_SIM_THRESHOLD: "0.42",
      KNOWLEDGE_FTS_THRESHOLD: "0.1",
      KNOWLEDGE_FTS_LATIN_THRESHOLD: "0.12",
    });
    expect(overridden.maxDistance).toBe(0.5);
    expect(overridden.simThreshold).toBe(0.42);
    expect(overridden.ftsThreshold).toBe(0.1);
    expect(overridden.ftsLatinThreshold).toBe(0.12);
    expect(overridden.maxChunks).toBe(PRE_CALIBRATION_DEFAULTS.maxChunks);
  });

  it("rejects garbage overrides loudly", () => {
    expect(() =>
      getKnowledgeSearchConfig({ KNOWLEDGE_MAX_DISTANCE: "yes please" }),
    ).toThrowError(/invalid knowledge search configuration/);
  });
});
