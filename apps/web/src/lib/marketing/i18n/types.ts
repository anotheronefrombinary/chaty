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

/** One question and its answer. Plain text — the FAQ renders no markup. */
export interface FaqEntry {
  q: string;
  a: string;
}

export interface Dictionary {
  /**
   * Nav labels, keyed by marketing route. The routes manifest keys itself off
   * `keyof Dictionary["routes"]`, so a route with no label cannot exist.
   */
  routes: {
    home: string;
    pricing: string;
    faq: string;
    legal: string;
    legalTerms: string;
    legalPrivacy: string;
    legalDpa: string;
    legalAiDisclosure: string;
    legalCredits: string;
  };

  /**
   * Page metadata. The five legal documents have none of their own: their
   * titles are the nav labels above and their descriptions are the summaries in
   * `legal.docs`, so a document cannot be described two different ways.
   */
  meta: {
    home: { title: string; description: string };
    pricing: { title: string; description: string };
    faq: { title: string; description: string };
    legal: { title: string; description: string };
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
    legalHeading: string;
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

  /**
   * The `/pricing` page. Chrome and prose only — every price, allowance, limit
   * and per-reply figure is projected from `PLANS` / `CREDIT_PACKS` through
   * `lib/marketing/pricing-source.ts`, and the comparison table's row labels
   * come from the shared `lib/plan.ts` maps, so a translated page cannot state
   * an entitlement the config does not grant.
   */
  pricing: {
    eyebrow: string;
    headline: string;
    subhead: string;
    ctaPrimary: string;
    /** Anchors down to the generated comparison table. */
    ctaSecondary: string;
    /** Rendered in a `warning` Badge while PRICING_STATUS is "placeholder". */
    indicative: string;
    note: string;

    /** The plan ladder — one bordered block, three columns. */
    plans: {
      heading: string;
      perMonth: string;
      /** Follows the trial length numeral. */
      trialDays: string;
      creditsPerMonth: string;
      recommended: string;
      /** Every plan CTA — routes to signup, never to a checkout session. */
      cta: string;
      /** Visually-hidden suffix so each CTA names its own plan. */
      ctaFor: string;
      channelsLabel: string;
      integrationsLabel: string;
      noIntegrations: string;
      seatsLabel: string;
      productsLabel: string;
    };

    /** The generated comparison table. */
    compare: {
      heading: string;
      lede: string;
      /** Header of the leftmost (row-label) column. */
      featureColumn: string;
      /** The three rows with no label map of their own. */
      rows: { price: string; allowance: string; trial: string };
      groups: {
        plan: string;
        channels: string;
        integrations: string;
        features: string;
        limits: string;
      };
      /** Visually-hidden readings of the ✓ / — glyphs. */
      included: string;
      notIncluded: string;
      /** Marker on the three dormant Meta channels + the footnote under it. */
      pendingMeta: string;
      pendingNote: string;
    };

    /** Top-up credit packs. */
    packs: {
      heading: string;
      lede: string;
      columns: {
        pack: string;
        credits: string;
        price: string;
        perReply: string;
      };
      note: string;
    };

    /** "Exactly what you're charged for" — the credit ledger. */
    ledger: {
      heading: string;
      lede: string;
      columns: { action: string; cost: string };
      rows: {
        aiReply: string;
        playground: string;
        takeover: string;
        failed: string;
        contactForm: string;
        catalog: string;
        order: string;
      };
      /** Cost cells: the numeral comes from the code, the unit from here. */
      creditUnit: string;
      creditUnitPlural: string;
      free: string;
      refunded: string;
      note: string;
    };

    close: {
      heading: string;
      body: string;
      cta: string;
      note: string;
    };
  };

  /**
   * `/faq`. The runtime source is THIS — typed content, not markdown — so the
   * questions participate in the same build-time translation guarantee as the
   * rest of the site and can be emitted as `FAQPage` JSON-LD.
   * `docs/marketing/faq.md` stays the drafting source.
   *
   * Every answer describes what runs TODAY. WhatsApp / Messenger / Instagram
   * are "built — waiting on Meta App Review", never "coming soon".
   */
  faq: {
    eyebrow: string;
    headline: string;
    subhead: string;
    note: string;
    /** aria-label on the in-page section index. */
    contentsLabel: string;
    groups: {
      start: {
        heading: string;
        items: {
          whatIsIt: FaqEntry;
          learn: FaqEntry;
          setup: FaqEntry;
          test: FaqEntry;
        };
      };
      behaviour: {
        heading: string;
        items: {
          invent: FaqEntry;
          unknown: FaqEntry;
          languages: FaqEntry;
          disclosure: FaqEntry;
        };
      };
      channels: {
        heading: string;
        items: {
          channels: FaqEntry;
          orders: FaqEntry;
          stores: FaqEntry;
          takeover: FaqEntry;
        };
      };
      billing: {
        heading: string;
        items: {
          pricing: FaqEntry;
          outOfCredits: FaqEntry;
          expiry: FaqEntry;
        };
      };
      data: {
        heading: string;
        items: {
          training: FaqEntry;
          isolation: FaqEntry;
          dpa: FaqEntry;
        };
      };
    };
    close: { heading: string; body: string; cta: string; note: string };
  };

  /**
   * `/legal` and the five documents. Chrome only — the documents themselves are
   * rendered from `docs/legal/*.md`, because the text counsel reviews and the
   * text a client is shown must be the same artefact (SPEC §14.6).
   */
  legal: {
    eyebrow: string;
    heading: string;
    lede: string;
    /** The publish-state notice: these are drafts, and say so. */
    draftBadge: string;
    draftHeading: string;
    draftBody: string;
    /** Visually-hidden prefix on an unresolved `{{PLACEHOLDER}}`. */
    placeholderPrefix: string;
    placeholderNote: string;
    contentsHeading: string;
    contentsLabel: string;
    versionLabel: string;
    backToIndex: string;
    readDocument: string;
    /** One-line summaries — also each document page's meta description. */
    docs: {
      terms: string;
      privacy: string;
      dpa: string;
      aiDisclosure: string;
      credits: string;
    };
    note: string;
  };

  notFound: {
    code: string;
    title: string;
    body: string;
    ctaHome: string;
    ctaDashboard: string;
  };
}
