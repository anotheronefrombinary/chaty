import type { Route } from "next";
import Link from "next/link";

import { Badge } from "@/components/ui/badge";
import { Button, buttonLinkFocus } from "@/components/ui/button";
import type { Dictionary } from "@/lib/marketing/i18n";
import { PRICING_STATUS, publicPlans } from "@/lib/marketing/pricing-source";

/**
 * Homepage band 5 — the pricing teaser (DARK).
 *
 * TOPOLOGY — ONE bordered block divided into three columns by shared internal
 * hairlines. Deliberately not three sibling cards: the plans are one ladder,
 * and three floating boxes would read as three products (and would need three
 * borders, three CTAs and a shadow to separate them — all banned).
 *
 * Prices, allowances and trial length are read from the real `PLANS` config via
 * `pricing-source.ts`, so the homepage cannot drift from what a signup grants.
 * While those prices are still stamped PLACEHOLDER, `PRICING_STATUS` makes the
 * band say so rather than quietly implying they are final.
 *
 * Accent budget: NO filled brand button here — the recommended plan is marked
 * with a `brand` badge and the only control is a `link` button. The page's two
 * `brand` buttons are the hero and the close, ~6 screens apart.
 */
export function PricingTeaser({
  dict,
}: {
  dict: Dictionary["home"]["pricing"];
}) {
  const plans = publicPlans();

  return (
    <section
      aria-labelledby="pricing-heading"
      className="dark bg-background text-foreground border-border border-t"
    >
      <div className="mx-auto w-full max-w-6xl px-6 py-20 sm:px-8 sm:py-24">
        <header className="max-w-[52ch]">
          <p className="text-brand text-sm font-medium">{dict.eyebrow}</p>
          <h2
            id="pricing-heading"
            className="mt-5 text-3xl leading-[1.08] font-semibold tracking-[-0.03em] text-balance sm:text-4xl"
          >
            {dict.heading}
          </h2>
          <p className="text-muted-foreground mt-6 text-lg text-pretty">
            {dict.subhead}
          </p>
        </header>

        <div className="border-border divide-border mt-12 grid divide-y rounded-xl border sm:grid-cols-3 sm:divide-x sm:divide-y-0 lg:mt-16">
          {plans.map((plan) => (
            <div key={plan.id} className="flex flex-col gap-4 p-6 sm:p-8">
              <div className="flex items-center gap-3">
                <h3 className="text-sm font-medium">{plan.label}</h3>
                {plan.recommended ? (
                  <Badge variant="brand">{dict.recommended}</Badge>
                ) : null}
              </div>

              <p className="tnum text-4xl leading-none font-semibold tracking-[-0.03em] sm:text-[2.75rem]">
                {plan.price}
              </p>
              <p className="text-muted-foreground -mt-2 text-sm">
                {plan.priceCents > 0 ? (
                  dict.perMonth
                ) : (
                  <>
                    <span className="tnum">{plan.trialDays}</span>{" "}
                    {dict.trialDays}
                  </>
                )}
              </p>

              <p className="text-muted-foreground mt-2 text-sm text-pretty">
                <span className="tnum text-foreground">
                  {plan.monthlyCreditAllowance.toLocaleString("en-US")}
                </span>{" "}
                {dict.creditsPerMonth}
              </p>
            </div>
          ))}
        </div>

        <div className="mt-6 flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
          <p className="text-muted-foreground max-w-[52ch] text-sm text-pretty">
            {PRICING_STATUS === "placeholder" ? (
              <Badge variant="warning" className="mr-2 align-middle">
                {dict.indicative}
              </Badge>
            ) : null}
            {dict.note}
          </p>
          {/*
            typedRoutes: `/pricing` is a sibling task in this plan. Asserted in
            exactly ONE place until its `page.tsx` lands, at which point the
            generated Route union covers it and the cast becomes a no-op.
          */}
          <Link
            href={"/pricing" as Route}
            className={`inline-block shrink-0 ${buttonLinkFocus}`}
          >
            <Button variant="link">{dict.seeAll}</Button>
          </Link>
        </div>
      </div>
    </section>
  );
}
