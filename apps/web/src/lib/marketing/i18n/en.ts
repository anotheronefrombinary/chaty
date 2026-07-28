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
  },

  meta: {
    home: {
      title: "chaty — AI support that answers from your store",
      description:
        "chaty answers your customers from your own catalog and knowledge — real prices, real stock, and an honest “I don’t know” instead of a guess.",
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
