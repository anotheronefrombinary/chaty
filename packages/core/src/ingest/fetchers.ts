/**
 * Document fetchers (SPEC §7.1 step 1).
 *
 *  url  → sitemap-first crawl: GET {origin}/sitemap.xml (fast-xml-parser,
 *         sitemap-index aware), falling back to same-prefix BFS from the seed.
 *         Scope is "same prefix": same origin + pathname under the seed's
 *         directory. robots.txt is respected (robots-parser), 50-page cap
 *         (SPEC v1), 2 concurrent fetches, 10s/page timeout, custom UA.
 *         Per-page extraction: linkedom DOMParser + @mozilla/readability
 *         (title + content HTML + textContent, boilerplate stripped); pages
 *         deduped by normalized content hash; non-HTML and non-2xx skipped.
 *  pdf  → unpdf extractText over the stored upload; zero extractable text is
 *         a PERMANENT failure with the SPEC hint (no OCR in v1).
 *  text/faq → raw content read from storage.
 *
 * STORAGE CONTRACT (documents.storage_path): every non-url document's raw
 * content lives in a file under UPLOADS_DIR, written by the documents service
 * (packages/core/src/documents/storage.ts — absolute server-generated
 * `UPLOADS_DIR/<tenantId>/<documentId>.<txt|pdf>` paths). This module only
 * reads; both absolute-inside-UPLOADS_DIR and relative-to-UPLOADS_DIR paths
 * resolve, anything escaping UPLOADS_DIR is rejected as a permanent failure.
 *
 * SSRF (ssrf.ts, SPEC §13): every outbound hop — seed, robots.txt, sitemap,
 * page, and EACH redirect (redirect: "manual", re-validated per hop) — passes
 * assertPublicUrl before it is fetched, so tenant-supplied seeds cannot pivot
 * the worker into localhost/RFC1918/metadata services. A blocked seed is a
 * permanent failure with the reason as the admin hint; a blocked mid-crawl
 * URL just counts as a per-page error. Test escape hatch:
 * INGEST_ALLOW_PRIVATE_TARGETS=1 (the local-fixture suites + dev e2e crawl
 * 127.0.0.1) — REFUSED under NODE_ENV=production, never set it in prod .env.
 *
 * v1 notes: robots Crawl-delay is not honored (concurrency 2 + tiny caps keep
 * us polite).
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { XMLParser } from "fast-xml-parser";
import { DOMParser } from "linkedom";
import { Readability } from "@mozilla/readability";
import robotsParser from "robots-parser";
import { extractText, getDocumentProxy } from "unpdf";
import { IngestError } from "./errors";
import { contentHashOf, normalizeWhitespace } from "./hash";
import { assertPublicUrl, SsrfBlockedError } from "./ssrf";

export const CRAWL_USER_AGENT = "chatybot/1.0 (+https://chaty.ge)";
export const CRAWL_PAGE_CAP = 50;
export const CRAWL_CONCURRENCY = 2;
export const PAGE_TIMEOUT_MS = 10_000;
/** How many child sitemaps of a sitemap index we bother to expand. */
const SITEMAP_INDEX_CAP = 5;
/** Candidate URLs considered before the page cap stops us (headroom for
 * duplicates/robots skips without unbounded frontier growth). */
const CANDIDATE_CAP = CRAWL_PAGE_CAP * 4;
/** Per-page HTML size guard — a runaway page must not eat the worker. */
const MAX_HTML_BYTES = 3_000_000;

export interface CrawledPage {
  /** Final URL after redirects. */
  url: string;
  title: string;
  /** Readability article HTML — input for heading-aware chunking. May be ""
   * when readability found no article; `text` then carries the fallback. */
  contentHtml: string;
  /** Plain text content (readability textContent or stripped-body fallback). */
  text: string;
}

export interface CrawlStats {
  candidatesSeen: number;
  fetched: number;
  skippedRobots: number;
  skippedOffScope: number;
  skippedNonHtml: number;
  skippedDuplicates: number;
  errors: number;
  usedSitemap: boolean;
}

export interface CrawlResult {
  pages: CrawledPage[];
  stats: CrawlStats;
}

export interface CrawlOptions {
  pageCap?: number;
  /** Injectable for tests; defaults to global fetch. */
  fetchImpl?: typeof fetch;
  /** Env source for the SSRF escape hatch; defaults to process.env. */
  env?: Record<string, string | undefined>;
}

/* ------------------------------------------------------------- plumbing */

type FetchImpl = typeof fetch;

/** Redirect hops we follow per request (each hop re-validated for SSRF). */
const MAX_REDIRECT_HOPS = 5;

/**
 * Test/dev-only SSRF bypass — the local-fixture suites and the dev e2e crawl
 * 127.0.0.1. Hard-refused under NODE_ENV=production: a stray flag in a prod
 * .env must not reopen the hole.
 */
function ssrfGuardDisabled(env: Record<string, string | undefined>): boolean {
  return (
    env["INGEST_ALLOW_PRIVATE_TARGETS"] === "1" &&
    env["NODE_ENV"] !== "production"
  );
}

/**
 * Guarded fetch: SSRF-validate the URL, fetch with redirect:"manual", and on
 * a 3xx re-validate the resolved Location before following (bounded hops).
 * A hop that fails validation throws SsrfBlockedError — callers' existing
 * catch paths turn that into a per-page error/skip. A 3xx with no usable
 * Location (or hops exhausted) is returned as-is; callers' !res.ok handling
 * applies.
 */
async function fetchWithTimeout(
  fetchImpl: FetchImpl,
  url: string,
  accept: string,
  guarded: boolean,
): Promise<Response> {
  let current = url;
  for (let hop = 0; ; hop++) {
    if (guarded) await assertPublicUrl(current);
    const res = await fetchImpl(current, {
      headers: { "user-agent": CRAWL_USER_AGENT, accept },
      redirect: "manual",
      signal: AbortSignal.timeout(PAGE_TIMEOUT_MS),
    });
    if (res.status < 300 || res.status >= 400) return res;
    const location = res.headers.get("location");
    if (location === null || hop >= MAX_REDIRECT_HOPS) return res;
    let next: URL;
    try {
      next = new URL(location, current);
    } catch {
      return res;
    }
    // Drain the 3xx body so the connection can be reused.
    await res.body?.cancel().catch(() => undefined);
    current = next.href;
  }
}

/** Same-prefix scope (SPEC §7.1): same origin + pathname under the seed's
 * directory. A seed with a file-ish last segment ("/docs/index.html") scopes
 * to its directory; an extensionless seed ("/docs") scopes to "/docs/" plus
 * the seed page itself. */
export function isInScope(candidate: URL, seed: URL): boolean {
  if (candidate.origin !== seed.origin) return false;
  if (candidate.pathname === seed.pathname) return true;
  const seedPath = seed.pathname;
  let dir: string;
  if (seedPath.endsWith("/")) {
    dir = seedPath;
  } else {
    const lastSegment = seedPath.slice(seedPath.lastIndexOf("/") + 1);
    dir = lastSegment.includes(".")
      ? seedPath.slice(0, seedPath.lastIndexOf("/") + 1)
      : `${seedPath}/`;
  }
  return candidate.pathname.startsWith(dir);
}

/** Parse + normalize a candidate URL: http(s) only, fragment dropped. */
function normalizeUrl(raw: string, base?: string): URL | null {
  let url: URL;
  try {
    url = base === undefined ? new URL(raw) : new URL(raw, base);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  url.hash = "";
  return url;
}

interface RobotsGate {
  isAllowed(url: string): boolean;
}

async function loadRobots(
  fetchImpl: FetchImpl,
  seed: URL,
  guarded: boolean,
): Promise<RobotsGate> {
  const robotsUrl = `${seed.origin}/robots.txt`;
  let body: string | null = null;
  try {
    const res = await fetchWithTimeout(fetchImpl, robotsUrl, "text/plain,*/*;q=0.8", guarded);
    if (res.ok) body = await res.text();
  } catch {
    // Unreachable robots.txt → crawl proceeds (same as absent).
  }
  if (body === null) return { isAllowed: () => true };
  const robots = robotsParser(robotsUrl, body);
  // `undefined` (URL not valid for this robots.txt) counts as allowed.
  return { isAllowed: (url) => robots.isAllowed(url, CRAWL_USER_AGENT) !== false };
}

/* -------------------------------------------------------------- sitemap */

const sitemapXmlParser = new XMLParser({
  ignoreAttributes: true,
  isArray: (tag) => tag === "url" || tag === "sitemap",
});

function locsOf(entries: unknown): string[] {
  if (!Array.isArray(entries)) return [];
  const out: string[] = [];
  for (const entry of entries) {
    const loc =
      typeof entry === "object" && entry !== null
        ? (entry as Record<string, unknown>)["loc"]
        : undefined;
    if (typeof loc === "string" && loc.trim() !== "") out.push(loc.trim());
  }
  return out;
}

async function fetchSitemapUrls(
  fetchImpl: FetchImpl,
  seed: URL,
  guarded: boolean,
): Promise<string[]> {
  const fetchOne = async (url: string): Promise<{ pageUrls: string[]; childSitemaps: string[] } | null> => {
    let xml: string;
    try {
      const res = await fetchWithTimeout(fetchImpl, url, "application/xml,text/xml,*/*;q=0.8", guarded);
      if (!res.ok) return null;
      xml = await res.text();
    } catch {
      return null;
    }
    let parsed: unknown;
    try {
      parsed = sitemapXmlParser.parse(xml);
    } catch {
      return null;
    }
    if (typeof parsed !== "object" || parsed === null) return null;
    const record = parsed as Record<string, unknown>;
    const urlset = record["urlset"] as Record<string, unknown> | undefined;
    const index = record["sitemapindex"] as Record<string, unknown> | undefined;
    return {
      pageUrls: locsOf(urlset?.["url"]),
      childSitemaps: locsOf(index?.["sitemap"]),
    };
  };

  const root = await fetchOne(`${seed.origin}/sitemap.xml`);
  if (root === null) return [];
  const pageUrls = [...root.pageUrls];
  for (const child of root.childSitemaps.slice(0, SITEMAP_INDEX_CAP)) {
    if (pageUrls.length >= CANDIDATE_CAP) break;
    const childResult = await fetchOne(child);
    if (childResult !== null) pageUrls.push(...childResult.pageUrls);
  }
  return pageUrls;
}

/* ----------------------------------------------------------- extraction */

interface ExtractedPage {
  title: string;
  contentHtml: string;
  text: string;
  links: string[];
}

/** Minimal element view used for the fallback text walk (no lib.dom types). */
interface ElementLike {
  textContent: string | null;
  querySelectorAll(selector: string): Iterable<ElementLike>;
  getAttribute?(name: string): string | null;
  remove?(): void;
}

export function extractPage(pageUrl: string, html: string): ExtractedPage {
  const doc = new DOMParser().parseFromString(html, "text/html") as unknown as {
    title: string;
    body: ElementLike | null;
    documentElement: ElementLike;
  };

  // Collect links BEFORE Readability mutates the tree.
  const links: string[] = [];
  const anchorHost = doc.body ?? doc.documentElement;
  for (const anchor of anchorHost.querySelectorAll("a[href]")) {
    const href = anchor.getAttribute?.("href");
    if (typeof href === "string" && href !== "") {
      const resolved = normalizeUrl(href, pageUrl);
      if (resolved !== null) links.push(resolved.href);
    }
  }

  const pageTitle = normalizeWhitespace(doc.title ?? "");

  // Readability's d.ts wants lib.dom's Document; linkedom's is structurally
  // compatible for everything readability touches (proven at runtime).
  const article = new Readability(doc as never, { charThreshold: 25 }).parse();
  if (article !== null && normalizeWhitespace(article.textContent ?? "") !== "") {
    return {
      title: normalizeWhitespace(article.title ?? "") || pageTitle,
      contentHtml: article.content ?? "",
      text: article.textContent ?? "",
      links,
    };
  }

  // Fallback for pages readability rejects entirely: strip obvious
  // boilerplate containers and take the body text.
  const body = doc.body;
  if (body !== null) {
    for (const junk of [...body.querySelectorAll("script,style,noscript,template,nav,header,footer,aside,form,iframe,svg")]) {
      junk.remove?.();
    }
  }
  return {
    title: pageTitle,
    contentHtml: "",
    text: normalizeWhitespace(body?.textContent ?? ""),
    links,
  };
}

/* ---------------------------------------------------------------- crawl */

async function fetchHtml(
  fetchImpl: FetchImpl,
  url: string,
  guarded: boolean,
): Promise<{ finalUrl: string; html: string } | "non-html" | "error"> {
  let res: Response;
  try {
    res = await fetchWithTimeout(fetchImpl, url, "text/html,application/xhtml+xml,*/*;q=0.8", guarded);
  } catch {
    return "error";
  }
  if (!res.ok) return "error";
  const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
  if (!contentType.includes("text/html") && !contentType.includes("application/xhtml")) {
    return "non-html";
  }
  let html: string;
  try {
    html = await res.text();
  } catch {
    return "error";
  }
  if (html.length > MAX_HTML_BYTES) html = html.slice(0, MAX_HTML_BYTES);
  return { finalUrl: res.url !== "" ? res.url : url, html };
}

/**
 * Crawl a site from a seed URL (SPEC §7.1): sitemap-first, BFS fallback,
 * same-prefix scope, robots respected, 50-page cap, 2-way concurrency,
 * pages deduped by normalized content hash.
 */
export async function crawlSite(seedUrl: string, options: CrawlOptions = {}): Promise<CrawlResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const pageCap = options.pageCap ?? CRAWL_PAGE_CAP;
  const guarded = !ssrfGuardDisabled(options.env ?? process.env);
  const seed = normalizeUrl(seedUrl);
  if (seed === null) {
    throw new IngestError(`invalid seed URL: ${JSON.stringify(seedUrl)}`, { permanent: true });
  }
  if (guarded) {
    // A non-public seed is a hopeless input, not a transient flake — fail the
    // document permanently with the reason as the admin-facing hint.
    try {
      await assertPublicUrl(seed.href);
    } catch (err) {
      if (err instanceof SsrfBlockedError) {
        throw new IngestError(`URL refused: ${err.message}`, { permanent: true, cause: err });
      }
      throw err;
    }
  }

  const stats: CrawlStats = {
    candidatesSeen: 0,
    fetched: 0,
    skippedRobots: 0,
    skippedOffScope: 0,
    skippedNonHtml: 0,
    skippedDuplicates: 0,
    errors: 0,
    usedSitemap: false,
  };
  const robots = await loadRobots(fetchImpl, seed, guarded);
  const pages: CrawledPage[] = [];
  const seenUrls = new Set<string>();
  const seenContent = new Set<string>();
  const frontier: string[] = [];

  /** Admit a candidate into the frontier if new, in scope, and robots-allowed. */
  const admit = (raw: string, base?: string): void => {
    if (stats.candidatesSeen >= CANDIDATE_CAP) return;
    const url = normalizeUrl(raw, base);
    if (url === null) return;
    if (seenUrls.has(url.href)) return;
    seenUrls.add(url.href);
    stats.candidatesSeen++;
    if (!isInScope(url, seed)) {
      stats.skippedOffScope++;
      return;
    }
    if (!robots.isAllowed(url.href)) {
      stats.skippedRobots++;
      return;
    }
    frontier.push(url.href);
  };

  /** Fetch + extract one URL; dedupe by content; queue discovered links. */
  const processUrl = async (url: string): Promise<void> => {
    const fetched = await fetchHtml(fetchImpl, url, guarded);
    if (fetched === "error") {
      stats.errors++;
      return;
    }
    if (fetched === "non-html") {
      stats.skippedNonHtml++;
      return;
    }
    stats.fetched++;
    const finalUrl = normalizeUrl(fetched.finalUrl);
    if (finalUrl === null) {
      stats.errors++;
      return;
    }
    if (!isInScope(finalUrl, seed)) {
      // Redirected out of scope.
      stats.skippedOffScope++;
      return;
    }
    const extracted = extractPage(finalUrl.href, fetched.html);
    for (const link of extracted.links) admit(link, finalUrl.href);
    if (normalizeWhitespace(extracted.text) === "") return;
    const hash = contentHashOf(extracted.text);
    if (seenContent.has(hash)) {
      stats.skippedDuplicates++;
      return;
    }
    seenContent.add(hash);
    pages.push({
      url: finalUrl.href,
      title: extracted.title || finalUrl.hostname,
      contentHtml: extracted.contentHtml,
      text: extracted.text,
    });
  };

  // Sitemap-first: seed the frontier from /sitemap.xml when it yields
  // in-scope URLs; otherwise BFS from the seed page. Either way the loop
  // below also follows in-scope links, so a sparse sitemap still expands.
  const sitemapUrls = await fetchSitemapUrls(fetchImpl, seed, guarded);
  if (sitemapUrls.length > 0) {
    stats.usedSitemap = true;
    for (const url of sitemapUrls) admit(url);
  }
  if (frontier.length === 0) {
    stats.usedSitemap = false;
    admit(seed.href);
  }

  while (frontier.length > 0 && pages.length < pageCap) {
    const batch = frontier.splice(0, CRAWL_CONCURRENCY);
    await Promise.all(batch.map((url) => processUrl(url)));
  }

  return { pages: pages.slice(0, pageCap), stats };
}

/* ------------------------------------------------------------- storage */

/**
 * Resolve documents.storage_path against UPLOADS_DIR, rejecting anything that
 * escapes it. Relative paths (the contract) and absolute paths already inside
 * UPLOADS_DIR both resolve; everything else is a permanent failure.
 */
export function resolveStoragePath(
  storagePath: string,
  env: Record<string, string | undefined> = process.env,
): string {
  const base = env["UPLOADS_DIR"];
  if (base === undefined || base.trim() === "") {
    throw new IngestError("UPLOADS_DIR is not configured", { permanent: false });
  }
  const baseResolved = path.resolve(base);
  const resolved = path.resolve(baseResolved, storagePath);
  if (resolved !== baseResolved && !resolved.startsWith(baseResolved + path.sep)) {
    throw new IngestError(
      `storage path ${JSON.stringify(storagePath)} escapes UPLOADS_DIR`,
      { permanent: true },
    );
  }
  return resolved;
}

/** SPEC §7.1 pdf → failed + hint. Exact copy the admin UI shows. */
export const SCANNED_PDF_HINT = "scanned PDF — no text layer (OCR arrives later)";

/** Extract the text layer of a stored PDF upload (unpdf / serverless pdf.js). */
export async function fetchPdfText(
  storagePath: string,
  env: Record<string, string | undefined> = process.env,
): Promise<string> {
  const filePath = resolveStoragePath(storagePath, env);
  let buffer: Buffer;
  try {
    buffer = await readFile(filePath);
  } catch (cause) {
    throw new IngestError(`stored PDF is unreadable at ${JSON.stringify(storagePath)}`, {
      permanent: true,
      cause,
    });
  }
  let text: string;
  try {
    const pdf = await getDocumentProxy(new Uint8Array(buffer));
    ({ text } = await extractText(pdf, { mergePages: true }));
  } catch (cause) {
    throw new IngestError("PDF could not be parsed — the file may be corrupt", {
      permanent: true,
      cause,
    });
  }
  if (normalizeWhitespace(text) === "") {
    throw new IngestError(SCANNED_PDF_HINT, { permanent: true });
  }
  return text;
}

/** Raw stored content for text/faq documents (see STORAGE CONTRACT above). */
export async function readStoredText(
  storagePath: string,
  env: Record<string, string | undefined> = process.env,
): Promise<string> {
  const filePath = resolveStoragePath(storagePath, env);
  try {
    return await readFile(filePath, "utf8");
  } catch (cause) {
    throw new IngestError(`stored file is unreadable at ${JSON.stringify(storagePath)}`, {
      permanent: true,
      cause,
    });
  }
}
