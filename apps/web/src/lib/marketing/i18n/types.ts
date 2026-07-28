/**
 * Marketing dictionary shape (SPEC §15.1). English-first; Georgian lives at
 * `/ka`.
 *
 * The whole translation guarantee is this file plus one annotation: `ka.ts`
 * declares `const ka: Dictionary`, so a missing or misspelled key is a
 * TypeScript error at build time. There is no runtime fallback machinery, and
 * there is no way to ship a half-translated page.
 *
 * RULE — no numbers in dictionaries. Prices, credit counts and plan limits are
 * read from `PLANS` (packages/core) at render time, never translated. That
 * removes the single biggest source of translation drift.
 */

export const LOCALES = ["en", "ka"] as const;
export type Locale = (typeof LOCALES)[number];

/** Human-readable, always shown in the language itself (never translated). */
export const LOCALE_NAMES: Record<Locale, string> = {
  en: "English",
  ka: "ქართული",
};

/** BCP-47 tags for `<html lang>` and `hreflang`. */
export const LOCALE_TAGS: Record<Locale, string> = {
  en: "en",
  ka: "ka",
};

export interface Dictionary {
  /**
   * Nav labels, keyed by marketing route. The routes manifest keys itself off
   * `keyof Dictionary["routes"]`, so a route with no label cannot exist.
   */
  routes: {
    home: string;
  };

  meta: {
    home: { title: string; description: string };
  };

  header: {
    /** Visually-hidden skip target label. */
    skipToContent: string;
    /** aria-label on the primary <nav>. */
    primaryNav: string;
    /** aria-label on the locale switcher. */
    localeSwitcher: string;
    logIn: string;
    startFree: string;
  };

  footer: {
    tagline: string;
    siteHeading: string;
    accountHeading: string;
    logIn: string;
    startFree: string;
    /** Sits after "© <year> chaty ·". */
    rights: string;
    aiDisclosure: string;
  };

  home: {
    eyebrow: string;
    headline: string;
    subhead: string;
    ctaPrimary: string;
    ctaSecondary: string;
    note: string;

    /**
     * Chrome around the scripted demo console. The transcript itself lives in
     * `lib/marketing/demo-script.ts` — it is product data (prices, row ids,
     * tool arguments) and dictionaries are digit-free by rule.
     */
    demo: {
      /** The fictional store the script runs against. */
      storeName: string;
      /** States plainly that the conversation is scripted. */
      scripted: string;
      /** aria-label on the transcript <ol>. */
      transcriptLabel: string;
      /** Visually-hidden speaker labels. */
      speakerCustomer: string;
      speakerAgent: string;
      /** Evidence rail heading + its row/tool/guard captions. */
      evidenceHeading: string;
      evidenceIntro: string;
      toolLabel: string;
      rowsLabel: string;
      guardLabel: string;
      noRows: string;
      /** Visually-hidden marker on the rows an answer actually quoted. */
      cited: string;
      /** The deferred live swap (renders only when a demo key is configured). */
      tryLive: string;
      /** Caption under the console. */
      footnote: string;
    };
  };

  notFound: {
    code: string;
    title: string;
    body: string;
    ctaHome: string;
    ctaDashboard: string;
  };
}
