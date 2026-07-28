import { Reveal } from "@/components/marketing/reveal";
import { HOME_FACTS } from "@/lib/marketing/home";
import type { Dictionary } from "@/lib/marketing/i18n";
import { featureLabel } from "@/lib/plan";

/**
 * Homepage band 1 — the fact rail (LIGHT).
 *
 * TOPOLOGY — a hairline-split rail, inset one column from the left edge and
 * stopping well short of the right. No cards, no icons, no grid of tiles: four
 * statements stacked on hairlines, each a numeral and the sentence it belongs
 * to. It is the quietest band on the page on purpose — it sits between the dark
 * hero and the dark grounding centrepiece as a breath.
 *
 * Every statement is TRUE and structural (DESIGN.md §8 bans fake metrics): the
 * numerals are derived in `lib/marketing/home.ts` from the real credit
 * reservation, the real integration list and the real live-channel set, so a
 * fourth store platform updates this band by itself. None of them is a usage,
 * uptime or customer-count claim.
 */
export function FactRail({ dict }: { dict: Dictionary["home"]["facts"] }) {
  return (
    <section
      aria-labelledby="facts-heading"
      className="bg-background text-foreground border-border border-t"
    >
      <div className="mx-auto w-full max-w-6xl px-6 py-16 sm:px-8 sm:py-20">
        <div className="lg:grid lg:grid-cols-12">
          {/* Inset to column 2, stopping at column 10 — deliberately off-centre. */}
          <div className="lg:col-span-9 lg:col-start-2">
            <h2 id="facts-heading" className="sr-only">
              {dict.heading}
            </h2>
            {/* Ruled sheet: a hairline above every statement, one below the last. */}
            <ul className="border-border border-b">
              {HOME_FACTS.map((fact, index) => (
                <Reveal as="li" key={fact.key} index={index}>
                  <div className="border-border flex flex-col gap-1 border-t py-6 sm:flex-row sm:items-baseline sm:gap-8">
                    <span className="tnum text-foreground w-16 shrink-0 text-4xl leading-none font-semibold tracking-tight sm:text-5xl">
                      {fact.value}
                    </span>
                    <span className="min-w-0">
                      <span className="text-foreground block text-lg text-pretty">
                        {dict[fact.key]}
                      </span>
                      {fact.detail.length > 0 ? (
                        <span className="text-muted-foreground mt-1 block text-sm">
                          {fact.detail.map(featureLabel).join(" · ")}
                        </span>
                      ) : null}
                    </span>
                  </div>
                </Reveal>
              ))}
            </ul>
          </div>
        </div>
      </div>
    </section>
  );
}
