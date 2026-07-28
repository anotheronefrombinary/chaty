import fs from "node:fs";
import path from "node:path";

import type { Dictionary } from "./i18n/types";
import type { MarketingRouteKey } from "./routes";
import { inlineText, parseMarkdown, type MdNode } from "./md";

/**
 * The legal set — served straight from `docs/legal/*.md`.
 *
 * The markdown in the repo is the artefact a lawyer reviews and the artefact
 * SPEC §14.6 versions for the acceptance record. Copying it into a dictionary
 * would create a second source of truth for a contract, so the pages read the
 * files and `md.ts` renders them.
 *
 * PUBLISH STATE — `docs/legal/README.md` is explicit: "None of these documents
 * may be published, shown at sign-up, or relied upon" until counsel has
 * reviewed them and completed every `{{PLACEHOLDER}}`. `LEGAL_PUBLISH_STATE`
 * respects that instead of quietly ignoring it: while it is `"draft"` the pages
 * carry a notice, are `noindex`, and are absent from the sitemap. The founder
 * has not supplied the entity name, address or contact yet, so those tokens
 * stay visibly unresolved on the page rather than being invented here.
 */

export type LegalPublishState = "draft" | "published";

/** Flip to "published" only when counsel has cleared the whole set. */
export const LEGAL_PUBLISH_STATE: LegalPublishState = "draft";

export function isLegalPublished(): boolean {
  return LEGAL_PUBLISH_STATE === "published";
}

export const LEGAL_SLUGS = ["terms", "privacy", "dpa", "ai-disclosure", "credits"] as const;
export type LegalSlug = (typeof LEGAL_SLUGS)[number];

export interface LegalDocumentSource {
  slug: LegalSlug;
  /** File name under the legal docs directory. */
  file: string;
  /** Public path — also the manifest entry's `path`. */
  href: string;
  /** Route/nav label key; the document's display name lives in the dictionary. */
  routeKey: MarketingRouteKey;
  /** Its one-line summary — the index row and the page's meta description. */
  summaryKey: keyof Dictionary["legal"]["docs"];
}

export const LEGAL_DOCUMENTS: readonly LegalDocumentSource[] = [
  {
    slug: "terms",
    file: "terms-of-service.md",
    href: "/legal/terms",
    routeKey: "legalTerms",
    summaryKey: "terms",
  },
  {
    slug: "privacy",
    file: "privacy-policy.md",
    href: "/legal/privacy",
    routeKey: "legalPrivacy",
    summaryKey: "privacy",
  },
  { slug: "dpa", file: "dpa.md", href: "/legal/dpa", routeKey: "legalDpa", summaryKey: "dpa" },
  {
    slug: "ai-disclosure",
    file: "ai-disclosure.md",
    href: "/legal/ai-disclosure",
    routeKey: "legalAiDisclosure",
    summaryKey: "aiDisclosure",
  },
  {
    slug: "credits",
    file: "credit-refund-policy.md",
    href: "/legal/credits",
    routeKey: "legalCredits",
    summaryKey: "credits",
  },
] as const;

/** Cross-document links in the markdown (`./dpa.md`) → the public paths. */
const INTERNAL_LINKS: Record<string, string> = Object.fromEntries(
  LEGAL_DOCUMENTS.flatMap((doc) => [
    [`./${doc.file}`, doc.href],
    [doc.file, doc.href],
  ]),
);

/**
 * Where the markdown lives. `MARKETING_DOCS_DIR` overrides it (a container may
 * mount `docs/` elsewhere); the default resolves the monorepo `docs/` from
 * `apps/web`, which is the cwd for both `next` and `vitest`.
 */
export function legalDocsDir(
  env: Record<string, string | undefined> = process.env,
): string {
  const override = env.MARKETING_DOCS_DIR?.trim();
  const base = override && override !== "" ? override : path.resolve(process.cwd(), "../../docs");
  return path.join(base, "legal");
}

export interface LegalDocument {
  slug: LegalSlug;
  href: string;
  /** The document's own `# Heading`, kept out of `nodes` so it renders once. */
  title: string;
  /** `Version:` from the document header block, for the page's meta line. */
  version: string | null;
  nodes: MdNode[];
  /** `## `/`### ` headings, for the in-page contents rail. */
  outline: { id: string; text: string; level: 2 | 3 }[];
}

const CACHE = new Map<LegalSlug, LegalDocument>();

export function findLegalDocument(slug: string): LegalDocumentSource | undefined {
  return LEGAL_DOCUMENTS.find((doc) => doc.slug === slug);
}

/**
 * Read + parse one document. Cached per process: the files are immutable at
 * runtime, and marketing renders per request under the app-wide
 * `force-dynamic`, so re-reading and re-parsing on every hit would be pure
 * waste.
 */
export function getLegalDocument(
  slug: LegalSlug,
  env: Record<string, string | undefined> = process.env,
): LegalDocument {
  const cached = CACHE.get(slug);
  if (cached) return cached;

  const source = findLegalDocument(slug);
  if (!source) throw new Error(`unknown legal document: ${slug}`);

  const file = path.join(legalDocsDir(env), source.file);
  const raw = fs.readFileSync(file, "utf8");
  const parsed = parseMarkdown(raw, {
    resolveHref: (href) => INTERNAL_LINKS[href] ?? (href.endsWith(".md") ? null : href),
  });

  // The `# Title` becomes the page's <h1>; leaving it in the body would print
  // it twice.
  const first = parsed[0];
  const title = first && first.kind === "heading" && first.level === 1 ? inlineText(first.children) : "";
  const nodes = title === "" ? parsed : parsed.slice(1);

  const document: LegalDocument = {
    slug,
    href: source.href,
    title,
    version: versionOf(nodes),
    nodes,
    outline: nodes.flatMap((node) =>
      node.kind === "heading" && (node.level === 2 || node.level === 3)
        ? [{ id: node.id, text: inlineText(node.children), level: node.level }]
        : [],
    ),
  };

  CACHE.set(slug, document);
  return document;
}

/** Every document, in reading order (ToS first — it incorporates the rest). */
export function getLegalDocuments(
  env?: Record<string, string | undefined>,
): LegalDocument[] {
  return LEGAL_DOCUMENTS.map((doc) => getLegalDocument(doc.slug, env));
}

/** `Version: 0.1.0-draft` out of the document's indented header block. */
function versionOf(nodes: readonly MdNode[]): string | null {
  for (const node of nodes) {
    if (node.kind !== "code") continue;
    const match = /^\s*Version:\s*(\S+)\s*$/m.exec(node.value);
    if (match) return match[1]!;
  }
  return null;
}
