import type { Metadata } from "next";
import Link from "next/link";

import { Button } from "@/components/ui/button";
import { DEFAULT_LOCALE, getDictionary } from "@/lib/marketing/i18n";
import { findMarketingRoute } from "@/lib/marketing/routes";
import { marketingMetadata } from "@/lib/marketing/seo";

const locale = DEFAULT_LOCALE;
const dict = getDictionary(locale);
const route = findMarketingRoute("home")!;

export const metadata: Metadata = marketingMetadata({
  route,
  locale,
  title: dict.meta.home.title,
  description: dict.meta.home.description,
});

/**
 * The homepage.
 *
 * This is band 0 (masthead + hero) only — the Demo Console, the grounding
 * centrepiece, the capability ledger, the pricing teaser and the close land in
 * the following tasks. Deliberately NOT a session-aware page: the old
 * `auth.api.getSession()` call is gone, so the HTML is identical for every
 * visitor (see the layout's caching contract).
 *
 * Accent budget: exactly one `variant="brand"` button on this viewport, and the
 * masthead above it carries none.
 */
export default function HomePage() {
  return (
    <section className="dark bg-background text-foreground">
      <div className="mx-auto w-full max-w-6xl px-6 py-24 sm:px-8 sm:py-32">
        <div className="grid gap-12 lg:grid-cols-12">
          <div className="lg:col-span-7">
            <p className="text-sm font-medium text-brand">
              {dict.home.eyebrow}
            </p>
            <h1 className="display mt-5 max-w-[18ch]">{dict.home.headline}</h1>
            <p className="mt-6 max-w-[62ch] text-lg text-muted-foreground text-pretty">
              {dict.home.subhead}
            </p>
            <div className="mt-10 flex flex-wrap items-center gap-3">
              <Link href="/signup">
                <Button variant="brand" size="lg">
                  {dict.home.ctaPrimary}
                </Button>
              </Link>
              <Link href="/login">
                <Button variant="outline" size="lg">
                  {dict.home.ctaSecondary}
                </Button>
              </Link>
            </div>
            <p className="mt-6 max-w-[52ch] text-sm text-muted-foreground">
              {dict.home.note}
            </p>
          </div>
        </div>
      </div>
    </section>
  );
}
