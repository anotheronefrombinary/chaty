import Link from "next/link";

import { Badge } from "@/components/ui/badge";
import { Button, buttonLinkFocus } from "@/components/ui/button";
import { DORMANT_CHANNELS } from "@/lib/marketing/home";
import type { Dictionary } from "@/lib/marketing/i18n";
import type { PublicPlan } from "@/lib/marketing/pricing-source";
import { CHANNEL_LABELS, INTEGRATION_LABELS } from "@/lib/plan";

/**
 * `/pricing` band 1 — the plan ladder (LIGHT).
 *
 * TOPOLOGY — ONE bordered block split into three columns by shared internal
 * hairlines, exactly as the homepage teaser: the plans are a single ladder, and
 * three floating cards would read as three products (and would need a shadow to
 * separate them, which DESIGN.md §4 bans outright).
 *
 * Everything a column states — price, allowance, trial length, channels, store
 * syncs, seats, catalog size — is projected from `PLANS`, so the page cannot
 * promise an entitlement the server will refuse.
 *
 * CTA CONTRACT: every button goes to `/signup`. Not to checkout — no payment
 * gateway is wired, and `/api/admin/plan/change` can legitimately answer
 * `gateway_pending`. A Buy button that dead-ends is worse than no button.
 *
 * Accent budget: no filled brand button in this band (the hero above carries the
 * page's first, the close carries its second). The recommended plan is marked
 * with a brand BADGE and every CTA is `outline`.
 */

const DORMANT: readonly string[] = DORMANT_CHANNELS;

export function PlanColumns({
  plans,
  dict,
  pendingMeta,
}: {
  plans: readonly PublicPlan[];
  dict: Dictionary["pricing"]["plans"];
  /** "pending Meta review" — the marker on the three dormant channels. */
  pendingMeta: string;
}) {
  return (
    <section
      aria-labelledby="plans-heading"
      className="bg-background text-foreground border-border border-t"
    >
      <div className="mx-auto w-full max-w-6xl px-6 py-16 sm:px-8 sm:py-20">
        <h2
          id="plans-heading"
          className="max-w-[24ch] text-2xl leading-[1.1] font-semibold tracking-[-0.03em] text-balance sm:text-3xl"
        >
          {dict.heading}
        </h2>

        <div className="border-border divide-border mt-10 grid divide-y rounded-xl border sm:grid-cols-3 sm:divide-x sm:divide-y-0">
          {plans.map((plan) => (
            <div key={plan.id} className="flex flex-col gap-5 p-6 sm:p-7">
              <div className="flex min-h-6 items-center gap-3">
                <h3 className="text-sm font-medium">{plan.label}</h3>
                {plan.recommended ? (
                  <Badge variant="brand">{dict.recommended}</Badge>
                ) : null}
              </div>

              <div>
                <p className="tnum text-4xl leading-none font-semibold tracking-[-0.03em]">
                  {plan.price}
                </p>
                <p className="text-muted-foreground mt-2 text-sm">
                  {plan.priceCents > 0 ? (
                    dict.perMonth
                  ) : (
                    <>
                      <span className="tnum">{plan.trialDays}</span>{" "}
                      {dict.trialDays}
                    </>
                  )}
                </p>
              </div>

              <p className="text-sm text-pretty">
                <span className="tnum font-medium">
                  {plan.monthlyCreditAllowance.toLocaleString("en-US")}
                </span>{" "}
                <span className="text-muted-foreground">
                  {dict.creditsPerMonth}
                </span>
              </p>

              <dl className="border-border mt-1 flex flex-col gap-3 border-t pt-5 text-sm">
                <div>
                  <dt className="text-muted-foreground text-xs font-medium tracking-wide uppercase">
                    {dict.channelsLabel}
                  </dt>
                  <dd className="mt-1 text-pretty">
                    {plan.channels.map((channel, index) => (
                      <span key={channel}>
                        {index > 0 ? " · " : null}
                        {CHANNEL_LABELS[channel] ?? channel}
                        {DORMANT.includes(channel) ? (
                          <span className="text-muted-foreground">
                            {" "}
                            ({pendingMeta})
                          </span>
                        ) : null}
                      </span>
                    ))}
                  </dd>
                </div>

                <div>
                  <dt className="text-muted-foreground text-xs font-medium tracking-wide uppercase">
                    {dict.integrationsLabel}
                  </dt>
                  <dd className="mt-1 text-pretty">
                    {plan.integrations.length > 0 ? (
                      plan.integrations
                        .map(
                          (platform) =>
                            INTEGRATION_LABELS[platform] ?? platform,
                        )
                        .join(" · ")
                    ) : (
                      <span className="text-muted-foreground">
                        {dict.noIntegrations}
                      </span>
                    )}
                  </dd>
                </div>

                <div className="text-muted-foreground">
                  <span className="tnum text-foreground">
                    {plan.limits.maxProducts.toLocaleString("en-US")}
                  </span>{" "}
                  {dict.productsLabel} ·{" "}
                  <span className="tnum text-foreground">
                    {plan.limits.maxTeamSeats}
                  </span>{" "}
                  {dict.seatsLabel}
                </div>
              </dl>

              <div className="mt-auto pt-2">
                <Link href="/signup" className={`inline-block ${buttonLinkFocus}`}>
                  <Button variant="outline" className="w-full sm:w-auto">
                    {dict.cta}
                    <span className="sr-only">
                      {" "}
                      {dict.ctaFor} {plan.label}
                    </span>
                  </Button>
                </Link>
              </div>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}
