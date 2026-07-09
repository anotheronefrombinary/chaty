/**
 * Heading-aware chunking (SPEC §7.1 step 2).
 *
 *  - Sections are cut at h1–h3 boundaries (from readability's content HTML)
 *    or markdown-ish headings on plain text (# / ## / ### plus setext ===/---).
 *  - Long sections are packed into chunks targeting 400–600 tokens
 *    (js-tiktoken cl100k estimate) with ~10% token overlap between successive
 *    chunks of the SAME section. Short sections stay as single small chunks —
 *    the 400 floor governs where to split, it never pads or merges sections
 *    (retrieval precision beats uniform size).
 *  - Every chunk is prefixed with its breadcrumb: "Doc title > Section — ".
 *  - faq: one chunk per Q&A pair, NEVER split regardless of size; if no pair
 *    structure is detectable the text falls back to normal chunking and the
 *    result is flagged (`pairedAsFaq: false`) so the pipeline can record it.
 */
import { DOMParser } from "linkedom";
import { estimateTokens } from "../embeddings/tokens";
import { normalizeWhitespace } from "./hash";

export interface BuiltChunk {
  /** Breadcrumb-prefixed content — exactly what gets embedded and stored. */
  content: string;
  /** cl100k estimate of the full `content` (recorded on chunks.token_count). */
  tokenCount: number;
  /** "Doc title > Section > Subsection" — also stored in chunk metadata. */
  breadcrumb: string;
}

export interface ChunkOptions {
  /** Upper packing bound per chunk (tokens, incl. breadcrumb). Default 600. */
  targetMax?: number;
  /** Overlap carried between successive chunks of one section. Default 60 (~10%). */
  overlapTokens?: number;
}

const TARGET_MAX = 600;
const OVERLAP_TOKENS = 60;
/** Packing granularity: paragraphs are pre-split to units of at most this many
 * tokens so the greedy packer and the overlap seeding have sane resolution. */
const UNIT_MAX_TOKENS = 150;
const HEADING_MAX_CHARS = 200;

interface Section {
  /** Heading path (h1 > h2 > h3 texts), excluding the document title. */
  path: string[];
  /** Paragraph-ish text blocks in document order. */
  parts: string[];
}

interface Unit {
  text: string;
  tokens: number;
}

/* ------------------------------------------------------------------ HTML */

/** h1 included although readability demotes article h1s to h2 — direct HTML
 * (non-readability callers, tests) may still carry h1s. h4+ reads as body. */
const HEADING_LEVEL: Record<string, number> = { h1: 1, h2: 2, h3: 3 };

const SKIP_TAGS = new Set([
  "script", "style", "noscript", "template", "nav", "header", "footer",
  "aside", "form", "iframe", "svg", "button", "select", "option",
]);

/** Block leaves whose textContent is taken whole (no further descent). */
const LEAF_TAGS = new Set([
  "p", "li", "pre", "blockquote", "td", "th", "dt", "dd",
  "figcaption", "caption", "summary",
]);

const ELEMENT_NODE = 1;
const TEXT_NODE = 3;

/** Minimal structural view of linkedom nodes — we deliberately do not depend
 * on lib.dom types (this package compiles without the DOM lib). */
interface DomNodeLike {
  nodeType: number;
  localName?: string;
  textContent: string | null;
  childNodes: Iterable<DomNodeLike>;
}

function collectHtmlSections(root: DomNodeLike): Section[] {
  const sections: Section[] = [{ path: [], parts: [] }];
  const stack: { level: number; text: string }[] = [];

  const currentSection = (): Section => sections[sections.length - 1] as Section;

  const visit = (node: DomNodeLike): void => {
    for (const child of node.childNodes) {
      if (child.nodeType === TEXT_NODE) {
        // Stray text directly under a container (readability leaves these
        // around <br>-separated content).
        const text = normalizeWhitespace(child.textContent ?? "");
        if (text !== "") currentSection().parts.push(text);
        continue;
      }
      if (child.nodeType !== ELEMENT_NODE) continue;
      const tag = (child.localName ?? "").toLowerCase();
      if (SKIP_TAGS.has(tag)) continue;

      const level = HEADING_LEVEL[tag];
      if (level !== undefined) {
        const text = normalizeWhitespace(child.textContent ?? "").slice(0, HEADING_MAX_CHARS);
        while (stack.length > 0 && (stack[stack.length - 1] as { level: number }).level >= level) {
          stack.pop();
        }
        if (text !== "") stack.push({ level, text });
        sections.push({ path: stack.map((h) => h.text), parts: [] });
        continue;
      }
      if (LEAF_TAGS.has(tag)) {
        const text = normalizeWhitespace(child.textContent ?? "");
        if (text !== "") currentSection().parts.push(text);
        continue;
      }
      visit(child);
    }
  };

  visit(root);
  return sections;
}

/* ------------------------------------------------------------------ text */

const ATX_HEADING = /^(#{1,3})\s+(.+?)\s*#*\s*$/;
const SETEXT_H1 = /^={3,}\s*$/;
const SETEXT_H2 = /^-{3,}\s*$/;

function collectTextSections(text: string): Section[] {
  const sections: Section[] = [{ path: [], parts: [] }];
  const stack: { level: number; text: string }[] = [];
  let paragraph: string[] = [];

  const flushParagraph = (): void => {
    if (paragraph.length === 0) return;
    const joined = normalizeWhitespace(paragraph.join(" "));
    if (joined !== "") (sections[sections.length - 1] as Section).parts.push(joined);
    paragraph = [];
  };
  const heading = (level: number, headingText: string): void => {
    flushParagraph();
    while (stack.length > 0 && (stack[stack.length - 1] as { level: number }).level >= level) {
      stack.pop();
    }
    const clean = normalizeWhitespace(headingText).slice(0, HEADING_MAX_CHARS);
    if (clean !== "") stack.push({ level, text: clean });
    sections.push({ path: stack.map((h) => h.text), parts: [] });
  };

  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string;
    const trimmed = line.trim();
    if (trimmed === "") {
      flushParagraph();
      continue;
    }
    const atx = ATX_HEADING.exec(trimmed);
    if (atx) {
      heading((atx[1] as string).length, atx[2] as string);
      continue;
    }
    const next = (lines[i + 1] ?? "").trim();
    const setextLevel = SETEXT_H1.test(next) ? 1 : SETEXT_H2.test(next) ? 2 : 0;
    if (setextLevel !== 0 && trimmed.length <= 120 && paragraph.length === 0) {
      heading(setextLevel, trimmed);
      i++; // consume the underline
      continue;
    }
    paragraph.push(trimmed);
  }
  flushParagraph();
  return sections;
}

/* --------------------------------------------------------------- packing */

const SENTENCE_SPLIT = /(?<=[.!?…])\s+/u;

/** Split one paragraph into units of ≤ unitMax tokens (sentences, then words). */
function splitToUnits(part: string, unitMax: number): Unit[] {
  const whole = estimateTokens(part);
  if (whole <= unitMax) return [{ text: part, tokens: whole }];

  const pieces = part.split(SENTENCE_SPLIT).filter((s) => s.trim() !== "");
  const units: Unit[] = [];
  let buffer = "";
  let bufferTokens = 0;

  const flush = (): void => {
    if (buffer !== "") units.push({ text: buffer, tokens: bufferTokens });
    buffer = "";
    bufferTokens = 0;
  };

  for (const piece of pieces) {
    let sentence = piece;
    let sentenceTokens = estimateTokens(sentence);
    if (sentenceTokens > unitMax) {
      // Pathological unbroken run — hard-split by words.
      flush();
      const words = sentence.split(" ");
      let chunkWords: string[] = [];
      for (const word of words) {
        chunkWords.push(word);
        if (estimateTokens(chunkWords.join(" ")) >= unitMax) {
          const joined = chunkWords.join(" ");
          units.push({ text: joined, tokens: estimateTokens(joined) });
          chunkWords = [];
        }
      }
      if (chunkWords.length > 0) {
        sentence = chunkWords.join(" ");
        sentenceTokens = estimateTokens(sentence);
      } else {
        continue;
      }
    }
    if (buffer !== "" && bufferTokens + sentenceTokens > unitMax) flush();
    buffer = buffer === "" ? sentence : `${buffer} ${sentence}`;
    bufferTokens += sentenceTokens;
  }
  flush();
  return units;
}

function buildBreadcrumb(title: string, path: string[]): string {
  const segments = [normalizeWhitespace(title), ...path].filter((s) => s !== "");
  const out: string[] = [];
  for (const segment of segments) {
    // Drop consecutive duplicates: readability often re-emits the page title
    // as the first heading — "Shipping > Shipping — ..." helps nobody.
    if (out.length === 0 || (out[out.length - 1] as string).toLowerCase() !== segment.toLowerCase()) {
      out.push(segment);
    }
  }
  return out.join(" > ");
}

function packSection(section: Section, title: string, options: Required<ChunkOptions>): BuiltChunk[] {
  const breadcrumb = buildBreadcrumb(title, section.path);
  const prefix = breadcrumb === "" ? "" : `${breadcrumb} — `;
  const units = section.parts.flatMap((part) => splitToUnits(part, UNIT_MAX_TOKENS));
  if (units.length === 0) return [];

  const bodyBudget = Math.max(options.targetMax - estimateTokens(prefix), 64);
  const groups: Unit[][] = [];
  let current: Unit[] = [];
  let currentTokens = 0;

  for (const unit of units) {
    if (current.length > 0 && currentTokens + unit.tokens > bodyBudget) {
      groups.push(current);
      // ~10% overlap: seed the next chunk with the closed chunk's tail units.
      const seed: Unit[] = [];
      let seedTokens = 0;
      for (let i = current.length - 1; i >= 0; i--) {
        const tail = current[i] as Unit;
        if (seedTokens + tail.tokens > options.overlapTokens) break;
        seed.unshift(tail);
        seedTokens += tail.tokens;
      }
      current = [...seed];
      currentTokens = seedTokens;
    }
    current.push(unit);
    currentTokens += unit.tokens;
  }
  if (current.length > 0) groups.push(current);

  return groups.map((group) => {
    const content = prefix + group.map((u) => u.text).join("\n");
    return { content, tokenCount: estimateTokens(content), breadcrumb };
  });
}

function packSections(sections: Section[], title: string, options: ChunkOptions): BuiltChunk[] {
  const resolved: Required<ChunkOptions> = {
    targetMax: options.targetMax ?? TARGET_MAX,
    overlapTokens: options.overlapTokens ?? OVERLAP_TOKENS,
  };
  return sections.flatMap((section) => packSection(section, title, resolved));
}

/* --------------------------------------------------------------- exports */

/**
 * Chunk readability content HTML (or any trusted HTML fragment) into
 * breadcrumb-prefixed chunks. `title` is the page/document title.
 */
export function chunkHtml(title: string, contentHtml: string, options: ChunkOptions = {}): BuiltChunk[] {
  const doc = new DOMParser().parseFromString(
    `<html><body>${contentHtml}</body></html>`,
    "text/html",
  ) as unknown as { body?: DomNodeLike; documentElement: DomNodeLike };
  const root = doc.body ?? doc.documentElement;
  return packSections(collectHtmlSections(root), title, options);
}

/** Chunk plain text (pdf/text documents) with markdown-ish heading detection. */
export function chunkText(title: string, text: string, options: ChunkOptions = {}): BuiltChunk[] {
  return packSections(collectTextSections(text), title, options);
}

export interface FaqChunkResult {
  chunks: BuiltChunk[];
  /** false → no Q&A structure found; chunks came from the plain-text fallback. */
  pairedAsFaq: boolean;
}

const Q_LINE = /^\s*(?:q|question)\s*\d*\s*[:.)\-–]\s*(.*)$/i;
const A_LINE = /^\s*(?:a|answer)\s*\d*\s*[:.)\-–]\s*(.*)$/i;

interface FaqPair {
  q: string;
  a: string;
}

/** Q:/A: marker format, tolerant of multi-line questions/answers. */
function parseMarkedPairs(text: string): FaqPair[] | null {
  const lines = text.split(/\r?\n/);
  const pairs: FaqPair[] = [];
  let q: string[] | null = null;
  let a: string[] | null = null;

  const flush = (): boolean => {
    if (q === null && a === null) return true;
    if (q === null || a === null) return false; // dangling Q or A → not FAQ-shaped
    const question = normalizeWhitespace(q.join(" "));
    const answer = normalizeWhitespace(a.join(" "));
    if (question === "" || answer === "") return false;
    pairs.push({ q: question, a: answer });
    q = null;
    a = null;
    return true;
  };

  for (const line of lines) {
    const qMatch = Q_LINE.exec(line);
    if (qMatch) {
      if (!flush()) return null;
      q = [qMatch[1] ?? ""];
      continue;
    }
    const aMatch = A_LINE.exec(line);
    if (aMatch) {
      if (q === null) return null; // answer before any question
      a = a === null ? [aMatch[1] ?? ""] : (a.push(aMatch[1] ?? ""), a);
      continue;
    }
    if (a !== null) a.push(line);
    else if (q !== null) q.push(line);
    // else: preamble before the first Q — ignored
  }
  if (!flush()) return null;
  return pairs.length > 0 ? pairs : null;
}

/** Blank-line-separated alternating paragraphs where every question ends in "?". */
function parseAlternatingPairs(text: string): FaqPair[] | null {
  const paragraphs = text
    .split(/\n\s*\n/)
    .map((p) => normalizeWhitespace(p))
    .filter((p) => p !== "");
  if (paragraphs.length < 2 || paragraphs.length % 2 !== 0) return null;
  const pairs: FaqPair[] = [];
  for (let i = 0; i < paragraphs.length; i += 2) {
    const q = paragraphs[i] as string;
    const a = paragraphs[i + 1] as string;
    if (!q.endsWith("?")) return null;
    pairs.push({ q, a });
  }
  return pairs;
}

/**
 * FAQ chunking: one chunk per Q&A pair, never split (SPEC §7.1) — an
 * over-long pair keeps its integrity and simply records a large token_count.
 * Unparseable input falls back to chunkText with `pairedAsFaq: false`.
 */
export function chunkFaq(title: string, text: string, options: ChunkOptions = {}): FaqChunkResult {
  const pairs = parseMarkedPairs(text) ?? parseAlternatingPairs(text);
  if (pairs === null) {
    return { chunks: chunkText(title, text, options), pairedAsFaq: false };
  }
  const breadcrumb = buildBreadcrumb(title, []);
  const prefix = breadcrumb === "" ? "" : `${breadcrumb} — `;
  return {
    pairedAsFaq: true,
    chunks: pairs.map(({ q, a }) => {
      const content = `${prefix}Q: ${q}\nA: ${a}`;
      return { content, tokenCount: estimateTokens(content), breadcrumb };
    }),
  };
}
