import type { Metadata } from "next";
import Link from "next/link";

import { DemoConsole } from "@/components/marketing/demo/demo-console";
import { GroundingBand } from "@/components/marketing/grounding/grounding-band";
import { CapabilityLedger } from "@/components/marketing/home/capability-ledger";
import { CloseBand } from "@/components/marketing/home/close-band";
import { FactRail } from "@/components/marketing/home/fact-rail";
import { GeorgianBand } from "@/components/marketing/home/georgian-band";
import { Objections } from "@/components/marketing/home/objections";
import { PricingTeaser } from "@/components/marketing/home/pricing-teaser";
import { SetupRail } from "@/components/marketing/home/setup-rail";
import { Button, buttonLinkFocus } from "@/components/ui/button";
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
 * The homepage — nine bands, each with its own topology, on the light/dark
 * rhythm D·L·D·L·L·D·L·L·D (DESIGN.md §6: dark is the hero).
 *
 *   0 masthead (from the layout) + hero      DARK   12-col split
 *   1 fact rail                              LIGHT  hairline rail, inset
 *   2 "It can't make things up"              DARK   sticky index + trace panels
 *   3 capability ledger                      LIGHT  editorial masthead + table
 *   4 setup rail                             LIGHT  horizontal rail, staggered
 *   5 pricing teaser                         DARK   one block, shared borders
 *   6 Georgian commerce                      LIGHT  convergence spine
 *   7 objections                             LIGHT  left-set <details> list
 *   8 close                                  DARK   oversized statement
 *
 * No two bands share a layout system and none is centred (DESIGN.md §8).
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
      <FactRail dict={dict.home.facts} />
      <GroundingBand dict={dict.home.grounding} />
      <CapabilityLedger dict={dict.home.ledger} />
      <SetupRail dict={dict.home.setup} />
      <PricingTeaser dict={dict.home.pricing} />
      <GeorgianBand dict={dict.home.georgian} />
      <Objections dict={dict.home.objections} />
      <CloseBand dict={dict.home.close} />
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
              <Link href="/signup" className={`inline-block ${buttonLinkFocus}`}>
                <Button variant="brand" size="lg">
                  {dict.home.ctaPrimary}
                </Button>
              </Link>
              <Link href="/login" className={`inline-block ${buttonLinkFocus}`}>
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
