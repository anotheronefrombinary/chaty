import type { Metadata } from "next";
import Link from "next/link";

import { FaqBand } from "@/components/marketing/faq/faq-band";
import { Button, buttonLinkFocus } from "@/components/ui/button";
import { faqJsonLd } from "@/lib/marketing/faq";
import { DEFAULT_LOCALE, getDictionary } from "@/lib/marketing/i18n";
import { findMarketingRoute } from "@/lib/marketing/routes";
import { canonicalUrl, marketingMetadata } from "@/lib/marketing/seo";

const locale = DEFAULT_LOCALE;
const dict = getDictionary(locale);
const route = findMarketingRoute("faq")!;

export const metadata: Metadata = marketingMetadata({
  route,
  locale,
  title: dict.meta.faq.title,
  description: dict.meta.faq.description,
});

/**
 * `/faq` — three bands on the D·L·D rhythm.
 *
 *   0 hero    DARK   asymmetric 12-col, copy left, the honesty note opposite
 *   1 answers LIGHT  sticky section index + native disclosures at 68ch
 *   2 close   DARK   oversized statement running into the footer
 *
 * The content source is the TYPED dictionary (`lib/marketing/faq.ts`), not
 * `docs/marketing/faq.md`: that is what makes a missing Georgian answer a build
 * error rather than an English paragraph on a Georgian page, and it is what
 * lets the same strings be emitted as `FAQPage` JSON-LD without a second copy
 * drifting from the visible text.
 *
 * Accent budget: exactly ONE `variant="brand"` button on the page, in the
 * close — the hero here is a reference-page hero, not a second pitch.
 */
export default function FaqPage() {
  const jsonLd = faqJsonLd(dict.faq, canonicalUrl(route, locale));

  return (
    <>
      <script
        type="application/ld+json"
        // The payload is our own copy; `<` is escaped so it can never close the
        // script element.
        dangerouslySetInnerHTML={{
          __html: JSON.stringify(jsonLd).replace(/</g, "\\u003c"),
        }}
      />

      <HeroBand />
      <FaqBand dict={dict.faq} />
      <CloseBand />
    </>
  );
}

function HeroBand() {
  const t = dict.faq;
  return (
    <section className="dark bg-background text-foreground">
      <div className="mx-auto w-full max-w-6xl px-6 py-20 sm:px-8 sm:py-24">
        <div className="grid gap-10 lg:grid-cols-12 lg:gap-12">
          <div className="lg:col-span-7">
            <p className="text-brand text-sm font-medium">{t.eyebrow}</p>
            <h1 className="mt-5 max-w-[20ch] text-4xl leading-[1.05] font-semibold tracking-[-0.03em] text-balance sm:text-5xl">
              {t.headline}
            </h1>
            <p className="text-muted-foreground mt-6 max-w-[58ch] text-lg text-pretty">
              {t.subhead}
            </p>
          </div>

          <div className="border-border lg:col-span-4 lg:col-start-9 lg:self-end lg:border-l lg:pl-8">
            <p className="text-muted-foreground max-w-[42ch] text-sm text-pretty">
              {t.note}
            </p>
          </div>
        </div>
      </div>
    </section>
  );
}

function CloseBand() {
  const t = dict.faq.close;
  return (
    <section
      aria-labelledby="faq-close-heading"
      className="dark bg-background text-foreground border-border border-t"
    >
      <div className="mx-auto w-full max-w-6xl px-6 py-24 sm:px-8 sm:py-28">
        <h2 id="faq-close-heading" className="display max-w-[16ch]">
          {t.heading}
        </h2>
        <p className="text-muted-foreground mt-8 max-w-[54ch] text-lg text-pretty">
          {t.body}
        </p>
        <div className="mt-10">
          <Link href="/signup" className={`inline-block ${buttonLinkFocus}`}>
            <Button variant="brand" size="lg">
              {t.cta}
            </Button>
          </Link>
        </div>
        <p className="text-muted-foreground mt-6 max-w-[52ch] text-sm text-pretty">
          {t.note}
        </p>
      </div>
    </section>
  );
}
