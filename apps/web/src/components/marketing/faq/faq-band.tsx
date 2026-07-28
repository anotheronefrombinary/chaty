import { Disclosure } from "@/components/ui/disclosure";
import { faqSections } from "@/lib/marketing/faq";
import type { Dictionary } from "@/lib/marketing/i18n";

/**
 * The FAQ body (LIGHT) — a sticky section index inset to the left, the
 * questions themselves left-set on hairlines at a 68ch measure (DESIGN.md §3).
 * Not a centred accordion stack, and no card grid: this is a reference page,
 * so it reads like a reference page.
 *
 * Each question is a native `<details>` (`ui/disclosure`), so the page is
 * keyboard-operable, screen-reader correct, findable by in-page search and
 * fully usable with JavaScript disabled — the answers are in the DOM at first
 * paint, which is also what makes the `FAQPage` JSON-LD honest.
 */
export function FaqBand({ dict }: { dict: Dictionary["faq"] }) {
  const sections = faqSections(dict);

  return (
    <section className="bg-background text-foreground border-border border-t">
      <div className="mx-auto w-full max-w-6xl px-6 py-20 sm:px-8 sm:py-24">
        <div className="lg:grid lg:grid-cols-12 lg:gap-12">
          <nav
            aria-label={dict.contentsLabel}
            className="lg:col-span-3 lg:sticky lg:top-24 lg:self-start"
          >
            <ul className="flex flex-wrap gap-x-6 gap-y-2 lg:flex-col lg:gap-2">
              {sections.map((section) => (
                <li key={section.key}>
                  <a
                    href={`#${section.id}`}
                    className="text-muted-foreground hover:text-foreground focus-visible:ring-ring focus-visible:ring-offset-background rounded-sm text-sm transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:outline-none"
                  >
                    {section.heading}
                  </a>
                </li>
              ))}
            </ul>
          </nav>

          <div className="mt-12 lg:col-span-8 lg:col-start-5 lg:mt-0">
            {sections.map((section, index) => (
              <section
                key={section.key}
                aria-labelledby={section.id}
                className={index === 0 ? "" : "mt-16"}
              >
                <h2
                  id={section.id}
                  className="scroll-mt-24 text-xl font-semibold tracking-[-0.02em] text-balance"
                >
                  {section.heading}
                </h2>
                <div className="border-border mt-6 max-w-[68ch] border-t">
                  {section.items.map((item) => (
                    <Disclosure key={item.id} id={item.id} summary={item.q}>
                      <p className="max-w-[68ch] pr-8">{item.a}</p>
                    </Disclosure>
                  ))}
                </div>
              </section>
            ))}
          </div>
        </div>
      </div>
    </section>
  );
}
