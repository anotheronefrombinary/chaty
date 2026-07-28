import type { Dictionary } from "./types";

/**
 * English — the source dictionary. Copy is drafted in `docs/marketing/*.md`
 * (refreshed 2026-07-28 to shipped reality) and lands here verbatim-ish.
 *
 * Truth rules that apply to every string added below:
 *   - Orders, human takeover, Telegram, WooCommerce/Shopify/CS-Cart sync and
 *     catalog v1.3 are SHIPPED — never call them "coming".
 *   - WhatsApp / Messenger / Instagram are built but dormant pending Meta App
 *     Review. Label them "Built — waiting on Meta App Review", never
 *     "coming soon".
 *   - No invented features, no fabricated metrics (DESIGN.md §8).
 */
const en: Dictionary = {
  routes: {
    home: "Home",
    pricing: "Pricing",
  },

  meta: {
    home: {
      title: "chaty — AI support that answers from your store",
      description:
        "chaty answers your customers from your own catalog and knowledge — real prices, real stock, and an honest “I don’t know” instead of a guess.",
    },
    pricing: {
      title: "chaty pricing — pay for replies, not for seats",
      description:
        "A plan opens the channels and store syncs; credits meter the replies. One credit is one AI reply — testing is free, and a reply your team writes costs nothing.",
    },
  },

  header: {
    skipToContent: "Skip to content",
    primaryNav: "Primary",
    localeSwitcher: "Language",
    logIn: "Log in",
    startFree: "Start free",
  },

  footer: {
    tagline:
      "Customer-support AI for online stores. It answers from your catalog and your policies — and says so when it doesn’t know.",
    siteHeading: "Site",
    accountHeading: "Account",
    logIn: "Log in",
    startFree: "Start free",
    rights: "All rights reserved.",
    aiDisclosure: "chaty tells customers they are talking to an AI agent.",
  },

  home: {
    eyebrow: "Grounded AI support for online stores",
    headline: "Customer-support AI that answers from your store — and never makes it up.",
    subhead:
      "Sync your catalog, add your policies, test it, paste one line of code on your site. chaty quotes real prices straight from your catalog, takes the order, and hands off to your team the moment it isn’t sure.",
    ctaPrimary: "Start free",
    ctaSecondary: "Log in",
    note: "No card required. Every answer is checked against your catalog before a customer ever sees it.",

    demo: {
      storeName: "Demo Shop",
      scripted: "Scripted example",
      transcriptLabel: "Scripted conversation between a customer and chaty",
      speakerCustomer: "Customer",
      speakerAgent: "chaty",
      evidenceHeading: "What it was allowed to say",
      evidenceIntro:
        "Each reply is built only from the rows below it. Nothing else about the store is in the model’s context.",
      toolLabel: "Tool call",
      rowsLabel: "Rows returned",
      guardLabel: "Guard",
      noRows: "Nothing came back",
      cited: "Quoted in the reply:",
      tryLive: "Try it live",
      footnote:
        "Real tool names, real guard checks. The last answer is the one we are proudest of: it says it doesn’t know.",
    },

    grounding: {
      eyebrow: "How the grounding works",
      heading: "It can’t make things up.",
      subhead:
        "Not a promise written into a prompt — four mechanisms in the code path, shown in the order they run on a factual turn.",
      indexLabel: "The four mechanisms",
      mechanisms: {
        boundary: {
          name: "Your store isn’t in the model",
          claim:
            "The prompt carries rules and identity. Not one price, stock level, promotion or policy — those can only arrive as tool results, during this turn.",
        },
        retrieval: {
          name: "It has to look before it answers",
          claim:
            "On a factual turn the first step is forced, not encouraged: the model cannot produce a reply until a retrieval tool has run.",
        },
        guards: {
          name: "Every number is checked in code",
          claim:
            "Deterministic checks — pure functions, no model involved — trace each amount back to the row it came from. The draft is held until they pass.",
        },
        flywheel: {
          name: "Every “I don’t know” becomes a draft",
          claim:
            "Honest misses cluster overnight into FAQ drafts your team answers once — so the same question is answered from your documents the next time.",
        },
      },
      labels: {
        contextHeading: "In the model’s context this turn",
        notInContext: "Not in context",
        classification: "Turn classified",
        stepConstraint: "Constraint on the first step",
        rewrittenQuery: "Rewritten search query",
        toolCall: "Tool call",
        rowsReturned: "Rows returned",
        rawResult: "raw result",
        rowsHeading: "Tool results this turn",
        draftAccepted: "Draft — sent",
        draftRejected: "Draft — refused",
        tracesTo: "traces to",
        tracesToNothing: "traces to nothing",
        violation: "Violation",
        traceListHeading: "Where each amount comes from",
        alsoChecked: "The same pass also refuses",
        outcomeHeading: "What happens to a refused draft",
        missHeading: "The miss",
        clusterHeading: "Overnight, the recurring misses cluster",
        draftHeading: "FAQ draft, waiting for your team",
        askedLabel: "Times asked",
        statusLabel: "Status",
        answerLabel: "Answer",
      },
    },

    facts: {
      heading: "The short version",
      creditPerReply: "credit per AI reply — that is the whole meter",
      humanReply: "credits when your team writes the reply instead",
      storeSyncs: "store platforms sync straight into the catalog",
      liveChannels: "channels a customer can reach you on today",
    },

    ledger: {
      eyebrow: "What actually runs today",
      heading: "The shipped surface, listed plainly.",
      lede: "No roadmap dressed up as features. Everything on this sheet is running in production and is yours on the first afternoon — including the one group that is finished and waiting on somebody else’s approval.",
      aside: "If a capability isn’t on this list, we haven’t built it. That is the entire point of publishing it as a spec sheet instead of a wall of icons.",
      columns: {
        capability: "Capability",
        where: "Where it runs",
        status: "Status",
      },
      statusLive: "Live",
      pendingHeading: "Meta channels",
      pendingStatus: "Built — waiting on Meta App Review",
      pendingNote:
        "The connect flow, the webhooks and the send path are shipped and tested. Meta decides when messages start flowing; until they do, these stay switched off rather than half-working.",
      rows: {
        grounded:
          "Grounded answers — every reply assembled from your catalog and your documents",
        catalog:
          "Catalog — categories, brands, variants, promotions and coupons, price tiers, translations",
        orders:
          "Orders — preview first, then confirm; every total recomputed on the server",
        takeover:
          "Human takeover — your reply pauses the agent for that conversation, resume when you’re done",
        sync: "Store sync — your products and stock kept in step",
        knowledge:
          "Knowledge — your pages and files fetched, chunked, embedded and cited",
        playground:
          "Playground — test the agent against your real catalog before a customer meets it",
      },
    },

    setup: {
      eyebrow: "From a website to a live agent",
      heading: "Three steps, and the last one is paste.",
      lede: "Nothing below is a mock-up: it is the actual ingest field, the actual answer trace, and the actual snippet — the same string the dashboard hands you.",
      beats: {
        ingest: {
          title: "Point it at your store",
          body: "Give it the pages you already wrote — shipping, returns, sizing. chaty fetches, extracts, chunks and embeds them, and from then on it answers in your words instead of guessing.",
        },
        why: {
          title: "Check what it will say",
          body: "The Playground opens every answer up: the tool it ran, the rows that came back, and the guard that cleared the numbers. You approve the machinery, not just the tone.",
        },
        embed: {
          title: "Paste one line",
          body: "One script tag and the widget is live on your site. Telegram is your own bot token away — same agent, same catalog, same guards.",
        },
      },
      ingestFieldLabel: "Page to ingest",
      ingestAction: "Ingest",
      ingestAlt:
        "In the dashboard: a field where you paste a page address from your store, and an Ingest button beside it.",
      whyPanelLabel: "Why this answer",
      whyQuestionLabel: "Customer asked",
      whyToolLabel: "Tool call",
      whyRowsLabel: "Rows returned",
      whyGuardLabel: "Guard",
      copyLabel: "Copy the snippet",
      snippetNote:
        "Your own key replaces the placeholder; every other character is what you paste.",
    },

    pricing: {
      eyebrow: "Plans and credits",
      heading: "A plan opens the doors. Credits meter the replies.",
      subhead:
        "The plan decides which channels, store connections and seats you get. Credits are the meter underneath — and a reply your team writes never touches them.",
      perMonth: "per month",
      trialDays: "days on the house",
      creditsPerMonth: "credits included each month",
      recommended: "Where most stores start",
      indicative: "Indicative — confirming before launch",
      seeAll: "Compare the plans in detail",
      note: "Prices in US dollars. Credit packs top up any plan when a busy month runs ahead of its allowance.",
    },

    georgian: {
      eyebrow: "Built for Georgian commerce",
      heading: "kaba finds კაბა. კაბა finds kaba.",
      lede: "Georgian shoppers type both ways — often in the same sentence — and no catalog is consistent either. Every product name, description and knowledge page is transliterated into Latin letters in Postgres, and so is every search, so the two spellings meet on the same row.",
      catalogLabel: "In your catalog",
      indexedLabel: "Indexed as",
      typedLabel: "Customer types",
      matchLabel: "Matches",
      georgianCatalogNote:
        "A Georgian-script name, found by a customer typing Latin letters — or Georgian ones.",
      latinCatalogNote:
        "A Latin-script name, found by a customer typing Georgian letters.",
      caveatHeading: "What this is not",
      caveat:
        "It is transliteration, letter by letter — not translation. Typing an English word for a product does not find its Georgian name; typing that name in either script does. The mapping lives in a database function, and the retrieval tests fail the build if it drifts.",
      footnote:
        "Names, brands, descriptions, categories and your ingested knowledge are all indexed this way.",
    },

    objections: {
      eyebrow: "The awkward questions",
      heading: "The things you would ask us in the third meeting.",
      items: {
        unknown: {
          q: "What happens when it doesn’t know?",
          a: "It says so, and offers your team. The refusal is a code path, not a polite request in a prompt — and the question is logged, clustered overnight and handed back to you as an FAQ draft, so the next customer gets an answer from your documents.",
        },
        invent: {
          q: "Can it invent a price or a discount?",
          a: "Deterministic checks run over every factual draft before a customer sees a single token of it. An amount that doesn’t trace back to a row the agent actually retrieved is refused with a violation code, and the turn is rewritten or handed to a human.",
        },
        catalog: {
          q: "Do I have to move my catalog?",
          a: "No. Connect WooCommerce, Shopify or CS-Cart and it syncs; or import a CSV; or add products by hand in the dashboard. Your store stays exactly where it is and stays the source of truth.",
        },
        human: {
          q: "What does it cost when my own team replies?",
          a: "Nothing. When someone on your team answers, the agent pauses for that conversation and no credit is spent until you hand it back.",
        },
        isolation: {
          q: "Is my data mixed in with other stores?",
          a: "No. Every table carries the store it belongs to, and Postgres itself enforces the isolation on every single query — including ours. It is not application code that could forget.",
        },
      },
    },

    close: {
      heading: "Answer every customer from your real catalog — or admit you don’t know.",
      body: "Connect your store, add the pages you already wrote, try it in the Playground, paste one line on your site. An afternoon, not a project.",
      cta: "Start free",
      note: "No card required. The trial comes with credits, so the conversations you test with are real ones.",
    },
  },

  pricing: {
    eyebrow: "Pricing",
    headline: "Pay for replies. Nothing you can’t understand.",
    subhead:
      "No per-seat tax, no per-agent fee, no token math. A plan decides what you can connect and comes with a monthly allowance of replies — and one credit is one AI reply to one of your customers. Testing is free, human replies are free.",
    ctaPrimary: "Start free",
    ctaSecondary: "Compare every plan",
    indicative: "Indicative — confirming before launch",
    note: "Prices in US dollars, billed monthly. Change plan whenever you like; credits you have already bought stay yours.",

    plans: {
      heading: "Three plans, one ladder",
      perMonth: "per month",
      trialDays: "days, no card",
      creditsPerMonth: "replies included each month",
      recommended: "Where most stores start",
      cta: "Start free",
      ctaFor: "on the plan",
      channelsLabel: "Channels",
      integrationsLabel: "Store sync",
      noIntegrations: "No store sync — CSV and manual products",
      seatsLabel: "seats",
      productsLabel: "products",
    },

    compare: {
      heading: "Compare the plans",
      lede: "This table is generated from the same configuration the server checks a request against, so it always says exactly what a plan grants — not what a page once claimed it did.",
      featureColumn: "What you get",
      rows: {
        price: "Monthly price",
        allowance: "Replies included each month",
        trial: "Free days",
      },
      groups: {
        plan: "The plan",
        channels: "Channels",
        integrations: "Store sync",
        features: "Product features",
        limits: "Limits",
      },
      included: "Included",
      notIncluded: "Not included",
      pendingMeta: "pending Meta review",
      pendingNote:
        "WhatsApp, Messenger and Instagram are built and merged — the connect flow, the webhooks and the send path all exist. They stay dormant until Meta App Review clears our app. Where your plan shows a tick, they switch on with no work on your side.",
    },

    packs: {
      heading: "Busy month? Top up. Credits stack.",
      lede: "Your allowance refreshes every billing month. If your customers arrive faster than that, buy a prepaid pack — it lands in the same balance and adds to it. No separate buckets, no plan change, no renegotiation.",
      columns: {
        pack: "Pack",
        credits: "Replies",
        price: "Price",
        perReply: "Per reply",
      },
      note: "The server always re-derives the amount and the credits from the pack you picked — a browser never names a price. Credits are spent oldest first.",
    },

    ledger: {
      heading: "Exactly what you’re charged for",
      lede: "You are charged per reply — not per conversation, and not per message a customer sends. A Telegram reply and a website reply cost the same.",
      columns: { action: "What happens", cost: "What it costs" },
      rows: {
        aiReply: "chaty replies to a customer",
        playground: "You test the agent in the Playground",
        takeover: "Someone on your team takes over the chat",
        failed: "A reply fails before the customer sees it",
        contactForm: "The “leave your details” form when you’re out of credits",
        catalog: "Adding products, syncing your store, re-crawling your site",
        order: "An order previewed or created in the chat",
      },
      creditUnit: "credit",
      creditUnitPlural: "credits",
      free: "Free",
      refunded: "Refunded automatically",
      note: "Run out and nothing breaks: the widget switches to the contact form and captures the customer for you, after a low-balance warning and a second one at zero.",
    },

    close: {
      heading: "Try it free. Pay when it starts working for you.",
      body: "The trial comes with real credits and no card, so the conversations you test with are the ones your customers will have.",
      cta: "Start free",
      note: "Bigger than Pro, or a custom arrangement? Start free and tell us in the dashboard — we’ll sort it.",
    },
  },

  notFound: {
    code: "404",
    title: "This page doesn’t exist",
    body: "The link may be outdated, or the page moved. If you were signed in, your catalog and conversations are untouched.",
    ctaHome: "Back to chaty.ge",
    ctaDashboard: "Go to your dashboard",
  },
};

export default en;
