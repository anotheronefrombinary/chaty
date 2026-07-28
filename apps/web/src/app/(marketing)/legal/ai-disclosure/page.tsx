import type { Metadata } from "next";

import { LegalDocumentView } from "@/components/marketing/legal/legal-document-view";
import { DEFAULT_LOCALE, getDictionary } from "@/lib/marketing/i18n";
import { getLegalDocument } from "@/lib/marketing/legal";
import { legalDocumentMetadata } from "@/lib/marketing/legal-page";

/**
 * AI disclosure — what the widget tells a customer, and why.
 *
 * The page is a shell: the text is `docs/legal/` markdown, rendered by
 * `lib/marketing/md.ts` so the artefact counsel reviews is the artefact a
 * client reads (SPEC §14.6). While `LEGAL_PUBLISH_STATE` is "draft" this page
 * is `noindex` and absent from the sitemap, and it wears the draft notice.
 */
export const metadata: Metadata = legalDocumentMetadata("ai-disclosure");

export default function AiDisclosurePage() {
  return (
    <LegalDocumentView
      doc={getLegalDocument("ai-disclosure")}
      dict={getDictionary(DEFAULT_LOCALE).legal}
    />
  );
}
