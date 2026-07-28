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

    /**
     * Band 2 — the grounding centrepiece. Chrome copy only: the mechanisms it
     * traces (tool names, arguments, scored rows, drafts, §16.4 violation
     * codes) are product data and live in `lib/marketing/grounding.ts`, which
     * is CI-checked against the real agent sources.
     */
    grounding: {
      eyebrow: string;
      heading: string;
      subhead: string;
      /** aria-label on the sticky mechanism index. */
      indexLabel: string;
      /** Names + one-line claims, keyed by `MechanismKind`. */
      mechanisms: {
        boundary: { name: string; claim: string };
        retrieval: { name: string; claim: string };
        guards: { name: string; claim: string };
        flywheel: { name: string; claim: string };
      };
      labels: {
        /** Truth boundary. */
        contextHeading: string;
        notInContext: string;
        /** Forced retrieval. */
        classification: string;
        stepConstraint: string;
        rewrittenQuery: string;
        toolCall: string;
        rowsReturned: string;
        rawResult: string;
        /** The guards. */
        rowsHeading: string;
        draftAccepted: string;
        draftRejected: string;
        /** Visually-hidden prefixes on a traced amount. */
        tracesTo: string;
        tracesToNothing: string;
        violation: string;
        /** Visible, connector-free trace list below the large breakpoint. */
        traceListHeading: string;
        alsoChecked: string;
        outcomeHeading: string;
        /** The flywheel. */
        missHeading: string;
        clusterHeading: string;
        draftHeading: string;
        askedLabel: string;
        statusLabel: string;
        answerLabel: string;
      };
    };

    /**
     * Band 1 — the fact rail. Every statement is a numeral followed by one of
     * these terms; the numerals come from `lib/marketing/home.ts` (derived from
     * the real platform lists), because dictionaries are digit-free by rule.
     */
    facts: {
      /** Visually-hidden heading for the rail's <ul>. */
      heading: string;
      creditPerReply: string;
      humanReply: string;
      storeSyncs: string;
      liveChannels: string;
    };

    /**
     * Band 3 — the capability ledger. A spec sheet of what runs today. Row
     * labels only: the surfaces each capability runs on are product nouns and
     * live in `lib/marketing/home.ts`.
     */
    ledger: {
      eyebrow: string;
      heading: string;
      lede: string;
      aside: string;
      columns: { capability: string; where: string; status: string };
      statusLive: string;
      /** The demoted group: built, dormant behind Meta App Review. */
      pendingHeading: string;
      pendingStatus: string;
      pendingNote: string;
      rows: {
        grounded: string;
        catalog: string;
        orders: string;
        takeover: string;
        sync: string;
        knowledge: string;
        playground: string;
      };
    };

    /** Band 4 — from a website to a live agent, in three real beats. */
    setup: {
      eyebrow: string;
      heading: string;
      lede: string;
      beats: {
        ingest: { title: string; body: string };
        why: { title: string; body: string };
        embed: { title: string; body: string };
      };
      /** Chrome on the three artifacts. */
      ingestFieldLabel: string;
      ingestAction: string;
      ingestAlt: string;
      whyPanelLabel: string;
      whyQuestionLabel: string;
      whyToolLabel: string;
      whyRowsLabel: string;
      whyGuardLabel: string;
      copyLabel: string;
      snippetNote: string;
    };

    /** Band 5 — the pricing teaser. Prices/credits/trial length come from PLANS. */
    pricing: {
      eyebrow: string;
      heading: string;
      subhead: string;
      perMonth: string;
      trialDays: string;
      creditsPerMonth: string;
      recommended: string;
      /** Shown while PRICING_STATUS is "placeholder". */
      indicative: string;
      seeAll: string;
      note: string;
    };

    /** Band 6 — Georgian commerce: the romanization proof. */
    georgian: {
      eyebrow: string;
      heading: string;
      lede: string;
      catalogLabel: string;
      indexedLabel: string;
      typedLabel: string;
      matchLabel: string;
      georgianCatalogNote: string;
      latinCatalogNote: string;
      caveatHeading: string;
      caveat: string;
      footnote: string;
    };

    /** Band 7 — objections, as a native <details> list. */
    objections: {
      eyebrow: string;
      heading: string;
      items: {
        unknown: { q: string; a: string };
        invent: { q: string; a: string };
        catalog: { q: string; a: string };
        human: { q: string; a: string };
        isolation: { q: string; a: string };
      };
    };

    /** Band 8 — the close, running into the footer. */
    close: {
      heading: string;
      body: string;
      cta: string;
      note: string;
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
