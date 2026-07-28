import type { Metadata } from "next";

import { DEFAULT_LOCALE, getDictionary } from "./i18n";
import { findLegalDocument, isLegalPublished, type LegalSlug } from "./legal";
import { findMarketingRoute } from "./routes";
import { marketingMetadata } from "./seo";

/**
 * The `metadata` export shared by the five legal document pages.
 *
 * A document's title is its nav label and its description is its one-line
 * summary, so a document cannot be described one way in the footer, another in
 * the index and a third in search results.
 *
 * NOINDEX AND THE SITEMAP MOVE TOGETHER: while `LEGAL_PUBLISH_STATE` is
 * "draft", `index` is false here and `app/sitemap.ts` drops the same routes.
 * Letting a search engine cache a draft contract is the failure mode this
 * exists to prevent.
 */
export function legalDocumentMetadata(slug: LegalSlug): Metadata {
  const source = findLegalDocument(slug);
  if (!source) throw new Error(`unknown legal document: ${slug}`);

  const dict = getDictionary(DEFAULT_LOCALE);
  const route = findMarketingRoute(source.routeKey);
  if (!route) throw new Error(`no marketing route for legal document: ${slug}`);

  return marketingMetadata({
    route,
    locale: DEFAULT_LOCALE,
    title: `${dict.routes[source.routeKey]} · chaty`,
    description: dict.legal.docs[source.summaryKey],
    index: isLegalPublished(),
  });
}
