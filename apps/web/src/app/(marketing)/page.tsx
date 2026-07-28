import type { Metadata } from "next";
import Link from "next/link";

import { DemoConsole } from "@/components/marketing/demo/demo-console";
import { GroundingBand } from "@/components/marketing/grounding/grounding-band";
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
 * Band 0 — masthead (rendered by the layout, sharing this dark band) + hero.
 * Band 2 — the grounding centrepiece. The capability ledger, the pricing teaser
 * and the close land in the following tasks.
 *
 * Layout: 12 columns, copy in 1–5, the demo console in 6–12 bleeding ~48px past
 * the container at ≥xl so it reads as a real surface rather than a screenshot
 * pasted into a box. Dark via `<section className="dark">` — `.dark` is a plain
 * class rule, so the subtree re-resolves the same tokens: no new CSS, no new
 * colors, `--brand-hue` still the only knob.
 *
 * Deliberately NOT session-aware: the old `auth.api.getSession()` call is gone,
 * so the HTML is identical for every visitor (the layout's caching contract).
 *
 * Accent budget: exactly one `variant="brand"` button on this viewport. The
 * masthead carries none, and the console's live control is `outline`.
 */
export default function HomePage() {
  return (
    <>
      <HeroBand />
      {/*
        Band 2 — the differentiator. Band 1 (the LIGHT fact rail) lands between
        these two in its own task; the dark band carries a top hairline so the
        seam reads deliberately either way.
      */}
      <GroundingBand dict={dict.home.grounding} />
    </>
  );
}

function HeroBand() {
  return (
    <section className="dark bg-background text-foreground">
      <div className="mx-auto w-full max-w-6xl px-6 py-20 sm:px-8 sm:py-24 lg:py-28">
        <div className="grid items-start gap-12 lg:grid-cols-12 lg:gap-10 xl:gap-14">
          <div className="lg:col-span-5">
            <p className="text-sm font-medium text-brand">{dict.home.eyebrow}</p>
            {/*
              The display TREATMENT (600 weight, -0.03em tracking, balanced
              wrap) at a scale the 5-column measure can hold — the pinned
              `.display` clamp is for the full-width band headlines further
              down the page.
            */}
            <h1 className="mt-5 text-4xl leading-[1.05] font-semibold tracking-[-0.03em] text-balance sm:text-5xl lg:text-[2.625rem] xl:text-5xl">
              {dict.home.headline}
            </h1>
            <p className="mt-6 max-w-[52ch] text-lg text-pretty text-muted-foreground">
              {dict.home.subhead}
            </p>
            <div className="mt-8 flex flex-wrap items-center gap-3">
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
            <p className="mt-6 max-w-[48ch] text-sm text-muted-foreground">
              {dict.home.note}
            </p>
          </div>

          <div className="lg:col-span-7 xl:-mr-12">
            <DemoConsole dict={dict.home.demo} />
          </div>
        </div>
      </div>
    </section>
  );
}
