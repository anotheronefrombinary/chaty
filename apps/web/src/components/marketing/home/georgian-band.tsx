import { ROMANIZATION_PROOFS } from "@/lib/marketing/home";
import type { Dictionary } from "@/lib/marketing/i18n";

/**
 * Homepage band 6 — built for Georgian commerce (LIGHT).
 *
 * TOPOLOGY — a convergence spine: catalog text on the left, what a customer
 * types on the right, and the single Latin token BOTH sides transliterate to
 * running down the middle. The layout is the explanation — nothing else on the
 * page reads inward from two edges.
 *
 * ⚠️ ACCURACY (a reviewer caught this once already). What ships is
 * CHARACTER-LEVEL romanization, not translation: migration 0019's
 * `chaty_romanize` rewrites Georgian letters as Latin ones, `products.search_latin`
 * and `chunks.search_latin` store the result, and `chaty_search_tsquery` puts the
 * customer's query through the SAME function — which is why a Georgian-script
 * name matches its Latin spelling and vice versa. It does NOT know what a word
 * means. A Georgian word shown matching an unrelated English product name would
 * be a false capability claim; `home.test.ts` re-derives every pair below from
 * the migration and fails the build if one stops being true.
 */
export function GeorgianBand({
  dict,
}: {
  dict: Dictionary["home"]["georgian"];
}) {
  return (
    <section
      aria-labelledby="georgian-heading"
      className="bg-background text-foreground border-border border-t"
    >
      <div className="mx-auto w-full max-w-6xl px-6 py-20 sm:px-8 sm:py-24">
        <header className="max-w-[54ch]">
          <p className="text-brand text-sm font-medium">{dict.eyebrow}</p>
          <h2
            id="georgian-heading"
            className="mt-5 text-3xl leading-[1.08] font-semibold tracking-[-0.03em] text-balance sm:text-4xl"
          >
            {dict.heading}
          </h2>
          <p className="text-muted-foreground mt-6 text-lg text-pretty">
            {dict.lede}
          </p>
        </header>

        <div className="mt-12 lg:mt-16">
          {/* Column captions — the spine's three readings. */}
          <div
            aria-hidden
            className="text-muted-foreground border-border hidden border-b pb-2 text-xs font-medium tracking-wide uppercase md:grid md:grid-cols-[1fr_auto_1fr] md:gap-8"
          >
            <span>{dict.catalogLabel}</span>
            <span className="text-center">{dict.indexedLabel}</span>
            <span className="md:text-right">{dict.typedLabel}</span>
          </div>

          <ul>
            {ROMANIZATION_PROOFS.map((proof) => (
              <li
                key={proof.catalog}
                className="border-border grid gap-6 border-b py-8 md:grid-cols-[1fr_auto_1fr] md:items-center md:gap-8"
              >
                {/* Left — exactly as the catalog stores it. */}
                <div>
                  <p className="text-muted-foreground text-xs font-medium tracking-wide uppercase md:hidden">
                    {dict.catalogLabel}
                  </p>
                  <p className="mt-1 text-2xl font-medium tracking-tight md:mt-0">
                    {proof.catalog}
                  </p>
                  <p className="text-muted-foreground mt-2 max-w-[38ch] text-sm text-pretty">
                    {proof.direction === "georgianCatalog"
                      ? dict.georgianCatalogNote
                      : dict.latinCatalogNote}
                  </p>
                </div>

                {/* Spine — the one Latin token both sides land on. */}
                <div className="border-border flex flex-col items-start gap-1 border-l pl-6 md:items-center md:border-x md:px-8 md:pl-8">
                  <p className="text-muted-foreground text-xs font-medium tracking-wide uppercase md:hidden">
                    {dict.indexedLabel}
                  </p>
                  <code className="tnum text-brand text-sm break-all">
                    {proof.catalogLatin}
                  </code>
                </div>

                {/* Right — what the customer actually types. */}
                <div className="md:text-right">
                  <p className="text-muted-foreground text-xs font-medium tracking-wide uppercase md:hidden">
                    {dict.typedLabel}
                  </p>
                  <ul className="mt-1 flex flex-col gap-2 md:mt-0 md:items-end">
                    {proof.queries.map((query) => (
                      <li key={query.typed}>
                        <span className="text-lg">{query.typed}</span>
                        <span className="sr-only">
                          {" "}
                          {dict.matchLabel} {proof.catalog}.{" "}
                        </span>
                        <code className="tnum text-muted-foreground ml-2 text-sm">
                          {query.latin}
                        </code>
                      </li>
                    ))}
                  </ul>
                </div>
              </li>
            ))}
          </ul>
        </div>

        {/* The honesty clause — the reason this band is credible at all. */}
        <div className="mt-10 max-w-[68ch]">
          <h3 className="text-sm font-semibold">{dict.caveatHeading}</h3>
          <p className="text-muted-foreground mt-2 text-pretty">
            {dict.caveat}
          </p>
          <p className="text-muted-foreground mt-4 text-sm text-pretty">
            {dict.footnote}
          </p>
        </div>
      </div>
    </section>
  );
}
