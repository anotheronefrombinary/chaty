/**
 * Chunker unit tests (SPEC §7.1 step 2) — pure, no DB:
 *  - heading-aware splits (h1–h3 in HTML, #/##/### + setext on text);
 *  - 400–600 token target sizes with ~10% overlap between successive chunks
 *    of one section;
 *  - breadcrumb prefix "Doc title > Section — " on every chunk;
 *  - faq: one chunk per Q&A pair, never split, with the plain-text fallback
 *    flagged;
 *  - content-hash normalization (whitespace/NFC churn is invisible, wording
 *    and case changes are not).
 */
import { describe, expect, it } from "vitest";
import { estimateTokens } from "../embeddings/tokens";
import { chunkFaq, chunkHtml, chunkText, type BuiltChunk } from "./chunker";
import { contentHashOf, normalizeForHash } from "./hash";

/** Strip the breadcrumb prefix off a chunk's content. */
function bodyOf(chunk: BuiltChunk): string {
  const prefix = chunk.breadcrumb === "" ? "" : `${chunk.breadcrumb} — `;
  expect(chunk.content.startsWith(prefix)).toBe(true);
  return chunk.content.slice(prefix.length);
}

function longProse(sentences: number, topic = "shipping"): string {
  return Array.from(
    { length: sentences },
    (_, i) =>
      `Sentence number ${i + 1} explains the ${topic} policy of this store in ample, verbose and thoroughly redundant detail purely for chunk-size testing.`,
  ).join(" ");
}

describe("chunkText — heading-aware splits + breadcrumbs", () => {
  const text = [
    "Intro paragraph before any heading, describing the help center.",
    "",
    "# Delivery",
    "",
    "We deliver across the country in two to four business days.",
    "",
    "## Tbilisi",
    "",
    "Orders inside Tbilisi arrive the next morning.",
    "",
    "### Express",
    "",
    "Express couriers deliver within three hours for a small fee.",
    "",
    "## Regions",
    "",
    "Regional deliveries are handled by our partner network.",
    "",
    "Returns",
    "=======",
    "",
    "Returns are accepted within fourteen days.",
  ].join("\n");

  const chunks = chunkText("Help Center", text);

  it("cuts sections at heading boundaries with nested breadcrumb paths", () => {
    expect(chunks.map((c) => c.breadcrumb)).toEqual([
      "Help Center",
      "Help Center > Delivery",
      "Help Center > Delivery > Tbilisi",
      "Help Center > Delivery > Tbilisi > Express",
      "Help Center > Delivery > Regions",
      "Help Center > Returns",
    ]);
  });

  it("prefixes every chunk with its breadcrumb + ' — '", () => {
    for (const chunk of chunks) {
      expect(chunk.content.startsWith(`${chunk.breadcrumb} — `)).toBe(true);
    }
    expect(bodyOf(chunks[1] as BuiltChunk)).toContain("two to four business days");
  });

  it("pops the heading stack correctly (setext ===/--- included)", () => {
    // "Regions" (h2) must not sit under "Tbilisi"; "Returns" (setext h1)
    // must reset to the root.
    const regions = chunks.find((c) => c.content.includes("partner network"));
    expect(regions?.breadcrumb).toBe("Help Center > Delivery > Regions");
    const returns = chunks.find((c) => c.content.includes("fourteen days"));
    expect(returns?.breadcrumb).toBe("Help Center > Returns");
  });

  it("records a positive cl100k token_count per chunk", () => {
    for (const chunk of chunks) {
      expect(chunk.tokenCount).toBe(estimateTokens(chunk.content));
      expect(chunk.tokenCount).toBeGreaterThan(0);
    }
  });

  it("returns [] for empty/whitespace text", () => {
    expect(chunkText("Anything", "")).toEqual([]);
    expect(chunkText("Anything", "  \n\n \t")).toEqual([]);
  });
});

describe("chunkText — target sizes and overlap", () => {
  // ~120 sentences ≈ 2.6k tokens in one section → several chunks.
  const chunks = chunkText("Long Guide", `# Policy\n\n${longProse(120)}`);

  it("splits a long section into multiple chunks capped near the 600-token target", () => {
    expect(chunks.length).toBeGreaterThanOrEqual(3);
    for (const chunk of chunks) {
      expect(chunk.tokenCount).toBeLessThanOrEqual(640);
    }
    // Non-final chunks pack close to the target (never tiny slivers).
    for (const chunk of chunks.slice(0, -1)) {
      expect(chunk.tokenCount).toBeGreaterThanOrEqual(350);
    }
  });

  it("carries ~10% overlap: each chunk starts with the tail of its predecessor", () => {
    for (let i = 1; i < chunks.length; i++) {
      const firstUnit = bodyOf(chunks[i] as BuiltChunk).split("\n")[0] as string;
      expect((chunks[i - 1] as BuiltChunk).content).toContain(firstUnit);
    }
  });

  it("does not split short sections (the 400 floor never merges or pads)", () => {
    const small = chunkText("Small", "# Note\n\nJust one short paragraph.");
    expect(small).toHaveLength(1);
    expect((small[0] as BuiltChunk).tokenCount).toBeLessThan(64);
  });
});

describe("chunkHtml — h1–h3 boundaries, boilerplate skipped", () => {
  const html = [
    "<h1>Delivery</h1>",
    `<p>${longProse(4, "delivery")}</p>`,
    "<h2>Tbilisi</h2>",
    "<p>Next-morning delivery inside the capital.</p>",
    "<h3>Express</h3>",
    "<ul><li>Three-hour express window.</li><li>Small express fee applies.</li></ul>",
    "<h2>Regions</h2>",
    "<p>Partner couriers cover the regions.</p>",
    "<nav>NAVJUNK</nav><script>var NAVJUNK=1;</script><footer>FOOTERJUNK</footer>",
  ].join("\n");

  const chunks = chunkHtml("Help", html);

  it("cuts at heading elements and nests breadcrumbs", () => {
    expect(chunks.map((c) => c.breadcrumb)).toEqual([
      "Help > Delivery",
      "Help > Delivery > Tbilisi",
      "Help > Delivery > Tbilisi > Express",
      "Help > Delivery > Regions",
    ]);
    expect(bodyOf(chunks[2] as BuiltChunk)).toContain("Three-hour express window.");
  });

  it("excludes script/nav/footer boilerplate from every chunk", () => {
    for (const chunk of chunks) {
      expect(chunk.content).not.toContain("NAVJUNK");
      expect(chunk.content).not.toContain("FOOTERJUNK");
    }
  });

  it("collapses a leading heading equal to the title (no 'Delivery > Delivery')", () => {
    const dup = chunkHtml("Delivery", "<h1>Delivery</h1><p>Body text of the page.</p>");
    expect(dup).toHaveLength(1);
    expect((dup[0] as BuiltChunk).breadcrumb).toBe("Delivery");
  });
});

describe("chunkFaq — one chunk per Q&A pair, never split", () => {
  it("parses Q:/A: marked pairs into one chunk each", () => {
    const text = [
      "Q: Do you deliver to Batumi?",
      "A: Yes, within three business days.",
      "Q: Can I pay cash on delivery?",
      "A: Cash and card are both accepted",
      "on delivery anywhere in Georgia.",
      "Q: Do you ship abroad?",
      "A: Not yet.",
    ].join("\n");
    const { chunks, pairedAsFaq } = chunkFaq("FAQ", text);
    expect(pairedAsFaq).toBe(true);
    expect(chunks).toHaveLength(3);
    expect((chunks[0] as BuiltChunk).content).toBe(
      "FAQ — Q: Do you deliver to Batumi?\nA: Yes, within three business days.",
    );
    // multi-line answer folded into its pair
    expect((chunks[1] as BuiltChunk).content).toContain("anywhere in Georgia");
    for (const chunk of chunks) {
      expect(chunk.tokenCount).toBe(estimateTokens(chunk.content));
    }
  });

  it("parses blank-line-separated alternating pairs when questions end in '?'", () => {
    const text = [
      "How long does delivery take?",
      "",
      "Two to four business days.",
      "",
      "What is the return window?",
      "",
      "Fourteen days from delivery.",
    ].join("\n");
    const { chunks, pairedAsFaq } = chunkFaq("Store FAQ", text);
    expect(pairedAsFaq).toBe(true);
    expect(chunks).toHaveLength(2);
    expect((chunks[1] as BuiltChunk).content).toBe(
      "Store FAQ — Q: What is the return window?\nA: Fourteen days from delivery.",
    );
  });

  it("NEVER splits an oversized pair — token_count simply exceeds the target", () => {
    const text = `Q: What is your full delivery policy?\nA: ${longProse(80, "faq")}`;
    const { chunks, pairedAsFaq } = chunkFaq("FAQ", text);
    expect(pairedAsFaq).toBe(true);
    expect(chunks).toHaveLength(1);
    expect((chunks[0] as BuiltChunk).tokenCount).toBeGreaterThan(600);
  });

  it("falls back to plain-text chunking (flagged) when no pair structure exists", () => {
    const text = `# Delivery\n\n${longProse(30)}`;
    const { chunks, pairedAsFaq } = chunkFaq("Not Really FAQ", text);
    expect(pairedAsFaq).toBe(false);
    expect(chunks.length).toBeGreaterThan(0);
    expect((chunks[0] as BuiltChunk).breadcrumb).toContain("Not Really FAQ");
  });
});

describe("content hashing (SPEC §7.1 skip-unchanged basis)", () => {
  it("is invariant to whitespace runs and unicode form", () => {
    expect(contentHashOf("Delivery  takes\n2   days")).toBe(contentHashOf("Delivery takes 2 days"));
    expect(contentHashOf("café latte")).toBe(contentHashOf("café latte"));
    expect(normalizeForHash("  a\t b \n")).toBe("a b");
  });

  it("changes when wording or case changes (real edits always re-embed)", () => {
    expect(contentHashOf("Delivery takes 2 days")).not.toBe(contentHashOf("Delivery takes 3 days"));
    expect(contentHashOf("delivery")).not.toBe(contentHashOf("Delivery"));
  });
});
