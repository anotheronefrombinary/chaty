import type { Metadata } from "next";
import Link from "next/link";

import { DraftNotice } from "@/components/marketing/legal/draft-notice";
import { DEFAULT_LOCALE, getDictionary } from "@/lib/marketing/i18n";
import { getLegalDocument, isLegalPublished, LEGAL_DOCUMENTS } from "@/lib/marketing/legal";
import { findMarketingRoute } from "@/lib/marketing/routes";
import { marketingMetadata } from "@/lib/marketing/seo";

const locale = DEFAULT_LOCALE;
const dict = getDictionary(locale);
const route = findMarketingRoute("legal")!;

export const metadata: Metadata = marketingMetadata({
  route,
  locale,
  title: dict.meta.legal.title,
  description: dict.meta.legal.description,
  index: isLegalPublished(),
});

/**
 * `/legal` — the index of the document set (D·L).
 *
 * Reading order, not alphabetical: the Terms incorporate the other four by
 * reference, which is how `docs/legal/README.md` tells a reviewing lawyer to
 * read them, and it is the order `LEGAL_DOCUMENTS` declares.
 *
 * Every row's version comes from the document itself, so this page cannot claim
 * a version the file does not carry.
 */
export default function LegalIndexPage() {
  const documents = LEGAL_DOCUMENTS.map((source) => ({
    source,
    doc: getLegalDocument(source.slug),
  }));

  return (
    <>
      <section className="dark bg-background text-foreground">
        <div className="mx-auto w-full max-w-6xl px-6 py-20 sm:px-8 sm:py-24">
          <div className="grid gap-10 lg:grid-cols-12 lg:gap-12">
            <div className="lg:col-span-7">
              <p className="text-brand text-sm font-medium">{dict.legal.eyebrow}</p>
              <h1 className="mt-5 max-w-[20ch] text-4xl leading-[1.05] font-semibold tracking-[-0.03em] text-balance sm:text-5xl">
                {dict.legal.heading}
              </h1>
              <p className="text-muted-foreground mt-6 max-w-[58ch] text-lg text-pretty">
                {dict.legal.lede}
              </p>
            </div>
          </div>
        </div>
      </section>

      <section className="bg-background text-foreground border-border border-t">
        <div className="mx-auto w-full max-w-6xl px-6 py-16 sm:px-8 sm:py-20">
          {isLegalPublished() ? null : (
            <DraftNotice dict={dict.legal} className="max-w-[68ch]" />
          )}

          <ul className="border-border mt-12 max-w-[68ch] border-t">
            {documents.map(({ source, doc }) => (
              <li key={source.slug} className="border-border border-b">
                <Link
                  href={source.href as "/legal/terms"}
                  className="group focus-visible:ring-ring focus-visible:ring-offset-background block rounded-sm py-6 focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:outline-none"
                >
                  <div className="flex items-baseline justify-between gap-6">
                    <h2 className="group-hover:text-brand font-medium transition-colors duration-150">
                      {dict.routes[source.routeKey]}
                    </h2>
                    {doc.version ? (
                      <span className="text-muted-foreground tnum shrink-0 text-xs">
                        {dict.legal.versionLabel} {doc.version}
                      </span>
                    ) : null}
                  </div>
                  <p className="text-muted-foreground mt-2 max-w-[62ch] text-sm text-pretty">
                    {dict.legal.docs[source.summaryKey]}
                  </p>
                </Link>
              </li>
            ))}
          </ul>

          <p className="text-muted-foreground mt-10 max-w-[62ch] text-sm text-pretty">
            {dict.legal.note}
          </p>
        </div>
      </section>
    </>
  );
}
