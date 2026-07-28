import type { Dictionary, FaqEntry } from "./i18n/types";

/**
 * The FAQ, projected from the dictionary.
 *
 * The runtime source is typed i18n content rather than `docs/marketing/faq.md`
 * on purpose: it inherits the build-time translation guarantee (a missing key
 * is a compile error in `ka.ts`), and structured entries are what `FAQPage`
 * JSON-LD needs. The markdown file stays the drafting source.
 *
 * Order is the dictionary's own key order — the literal in `en.ts` is the
 * running order of the page, and `i18n.test.ts` already holds every locale to
 * the same key set.
 */

export interface FaqItem extends FaqEntry {
  /** Stable anchor/`id`, e.g. `faq-billing-out-of-credits`. */
  id: string;
}

export interface FaqSection {
  key: string;
  id: string;
  heading: string;
  items: FaqItem[];
}

function kebab(key: string): string {
  return key.replace(/([a-z])([A-Z])/g, "$1-$2").toLowerCase();
}

export function faqSections(dict: Dictionary["faq"]): FaqSection[] {
  return Object.entries(dict.groups).map(([groupKey, group]) => ({
    key: groupKey,
    id: `faq-${kebab(groupKey)}`,
    heading: group.heading,
    items: Object.entries(group.items as Record<string, FaqEntry>).map(([itemKey, entry]) => ({
      id: `faq-${kebab(groupKey)}-${kebab(itemKey)}`,
      q: entry.q,
      a: entry.a,
    })),
  }));
}

/**
 * `FAQPage` structured data. Google requires the answer text to be the same
 * text the visitor sees, which is exactly what this returns — the strings are
 * rendered verbatim in the disclosures.
 */
export function faqJsonLd(dict: Dictionary["faq"], url: string) {
  return {
    "@context": "https://schema.org",
    "@type": "FAQPage",
    url,
    mainEntity: faqSections(dict).flatMap((section) =>
      section.items.map((item) => ({
        "@type": "Question",
        name: item.q,
        acceptedAnswer: { "@type": "Answer", text: item.a },
      })),
    ),
  };
}
