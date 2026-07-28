import type { Dictionary } from "@/lib/marketing/i18n";

/** Fixed order — the questions run from the most common to the most technical. */
const ORDER = ["unknown", "invent", "catalog", "human", "isolation"] as const;

/**
 * Homepage band 7 — the awkward questions (LIGHT).
 *
 * TOPOLOGY — a left-set disclosure list on hairlines, measure capped at 68ch
 * (DESIGN.md §3), with the right half of the grid left empty on purpose. After
 * six bands of apparatus the page ends its argument as plain text.
 *
 * Native `<details>`/`<summary>`: keyboard operable, announced correctly, found
 * by in-page search, and fully working with JavaScript disabled — no primitive,
 * no client bundle, no ARIA to get wrong. (The FAQ page's `ui/disclosure.tsx`
 * generalises this once there is a second caller.)
 */
export function Objections({
  dict,
}: {
  dict: Dictionary["home"]["objections"];
}) {
  return (
    <section
      aria-labelledby="objections-heading"
      className="bg-background text-foreground border-border border-t"
    >
      <div className="mx-auto w-full max-w-6xl px-6 py-20 sm:px-8 sm:py-24">
        <div className="lg:grid lg:grid-cols-12">
          <div className="lg:col-span-7">
            <p className="text-brand text-sm font-medium">{dict.eyebrow}</p>
            <h2
              id="objections-heading"
              className="mt-5 max-w-[20ch] text-3xl leading-[1.08] font-semibold tracking-[-0.03em] text-balance sm:text-4xl"
            >
              {dict.heading}
            </h2>

            <ul className="border-border mt-10 max-w-[68ch] border-t">
              {ORDER.map((key) => {
                const item = dict.items[key];
                return (
                  <li key={key} className="border-border border-b">
                    <details className="group">
                      <summary className="focus-visible:ring-ring focus-visible:ring-offset-background flex cursor-pointer list-none items-baseline gap-3 rounded-sm py-5 font-medium outline-none select-none focus-visible:ring-2 focus-visible:ring-offset-2 [&::-webkit-details-marker]:hidden">
                        <span
                          aria-hidden
                          className="text-muted-foreground group-open:text-brand mt-0.5 shrink-0 text-sm"
                        >
                          <span className="group-open:hidden">+</span>
                          <span className="hidden group-open:inline">−</span>
                        </span>
                        <span className="text-pretty">{item.q}</span>
                      </summary>
                      <p className="text-muted-foreground pb-5 pl-7 text-pretty">
                        {item.a}
                      </p>
                    </details>
                  </li>
                );
              })}
            </ul>
          </div>
        </div>
      </div>
    </section>
  );
}
