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
    faq: "FAQ",
    legal: "Legal",
    legalTerms: "Terms of Service",
    legalPrivacy: "Privacy Policy",
    legalDpa: "Data Processing Addendum",
    legalAiDisclosure: "AI disclosure",
    legalCredits: "Credits & refunds",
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
    faq: {
      title: "chaty FAQ — straight answers about what it does today",
      description:
        "How the agent learns your store, why it cannot invent a price, what happens when it does not know, which channels are live, and how credits work.",
    },
    legal: {
      title: "chaty legal — terms, privacy, DPA and AI disclosure",
      description:
        "The document set kept in the repository and rendered here: terms of service, privacy policy, data processing addendum, AI disclosure, and the credit and refund policy.",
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
    legalHeading: "Legal",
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

  faq: {
    eyebrow: "Questions we actually get",
    headline: "What chaty does today — and what it deliberately will not do.",
    subhead:
      "Every answer below describes something that ships right now. Where a surface is built but switched off, it says so in those words.",
    note: "Written for merchants, not for a search engine. If an answer here is wrong, the product is wrong — tell us and we will fix one of the two.",
    contentsLabel: "Sections",

    groups: {
      start: {
        heading: "Getting started",
        items: {
          whatIsIt: {
            q: "What is chaty, in one sentence?",
            a: "An AI customer-support agent for online stores: it learns your products and your policies, answers your customers around the clock in their own language, and hands off to your team the moment it is unsure — without making anything up.",
          },
          learn: {
            q: "How does it learn about my store?",
            a: "From the knowledge you already have. On WooCommerce, Shopify or CS-Cart, connect the store and your products, variants, categories, brands, images and prices sync straight in and stay in sync. Otherwise, point it at your website and it reads your pages, import a CSV, upload documents, paste text, or add products by hand. Whatever you give it becomes the only thing it is allowed to answer from.",
          },
          setup: {
            q: "How long does setup take, and do I need a developer?",
            a: "About a quarter of an hour to a working agent, and no. The onboarding wizard walks through your business name and website (it starts reading the site in the background), the about-text and tone, the key facts — hours, delivery zones, payment methods — then your catalog, a test, and the embed snippet. Going live is one line of code you paste into your site, and there is a button that emails it to whoever maintains the site for you.",
          },
          test: {
            q: "Can I test it before real customers see it?",
            a: "Yes, and you should. The Playground lets you chat with your own agent privately, and every answer shows exactly which product or document it came from — so you can find the gaps in your content before a customer does. Playground replies cost no credits.",
          },
        },
      },

      behaviour: {
        heading: "How the agent behaves",
        items: {
          invent: {
            q: "Will it make up prices or answers?",
            a: "No, and that is the core of how chaty is built. The model is never allowed to state a price, a stock status or a product detail from its own memory — those come only from a live lookup in your catalog, and policies are quoted from your documents. Then, before a factual reply is sent, plain code checks the draft against the exact data the agent was allowed to see in that conversation: every amount has to trace back to a real catalog row, every link has to be one of yours, and an invented discount or refund is rejected. Factual replies are held until that check passes, so an unverified number never reaches a customer mid-sentence.",
          },
          unknown: {
            q: "What happens when it does not know the answer?",
            a: "It says so, honestly, and offers to connect the customer with a human — taking an email or phone number first so you can follow up. It will not guess. Every one of those misses also lands on your dashboard as a knowledge gap, so you can see the real questions your content does not cover yet and close them.",
          },
          languages: {
            q: "What languages does it handle?",
            a: "The agent replies in whatever language the customer writes in — Georgian, Russian, English, or a mix of them in one sentence. Search works across scripts too: a customer who types “kaba” still matches your “კაბა” listing, and the other way round, because Georgian and Latin are romanized character by character in retrieval and tested on every build. That is script matching, not translation: an English word will not match an unrelated Georgian one.",
          },
          disclosure: {
            q: "Does it tell customers they are talking to an AI?",
            a: "Yes, by default — a short line in the widget says so. It is honest, it builds trust, and it is what the EU AI Act's transparency rules expect of a system people interact with. You can adjust the wording; the disclosure itself stays.",
          },
        },
      },

      channels: {
        heading: "Channels, orders and integrations",
        items: {
          channels: {
            q: "Where does the agent work — which channels?",
            a: "Live today: the chat widget on your website, and Telegram through your own BotFather bot. Same agent, same knowledge, one inbox. WhatsApp, Instagram and Messenger are built and merged — the connect flow, the webhooks and the send path all exist — and stay dormant until Meta App Review clears our app. Where your plan includes them, they switch on with no work on your side.",
          },
          orders: {
            q: "Can it take orders?",
            a: "Yes, this ships today. The agent confirms the items, quantities and address, then previews the order with every line total, discount, coupon and delivery fee recomputed on our server from your real catalog — never from the model's arithmetic. Only after the customer confirms, against a signed single-use token bound to exactly the preview they saw, is the order created. It lands in your dashboard and in your Telegram with confirm and ship actions.",
          },
          stores: {
            q: "Can it connect to my Shopify or WooCommerce store?",
            a: "Yes. Catalog sync for WooCommerce, Shopify and CS-Cart is live: products, variants, prices, stock, categories, brands and images stay in sync, and a re-sync updates in place instead of duplicating. The catalog also carries a real category tree, brands, galleries, tags, customer price tiers, promotions with coupon codes, and per-language product translations. CSV import and manual entry still work if your store runs on something else.",
          },
          takeover: {
            q: "Can a human on my team take over a conversation?",
            a: "Yes. Your team can step into a live chat from the shared inbox or straight from the Telegram thread; the AI pauses the moment a human speaks and resumes on your word. When the agent hands off by itself, you get an alert with the customer's contact and the last few messages. Replies your team writes never cost credits.",
          },
        },
      },

      billing: {
        heading: "Credits and billing",
        items: {
          pricing: {
            q: "How does pricing work?",
            a: "Two parts. Your plan is the access layer — which channels and store syncs you can connect, how many seats and products you get, whether you have the shared inbox — and it includes a monthly allowance of replies. Credits are the meter: one credit is one AI reply to a customer, on any channel. If a busy month outruns the allowance, a prepaid pack tops up the same balance. The pricing page carries the current figures, read live from the same configuration the server bills against.",
          },
          outOfCredits: {
            q: "What happens when I run out of credits?",
            a: "Your customers never see an error. The widget switches to a short “leave your details and we will get back to you” form and captures the contact for you. Low-balance warnings go out well before that, and again when the balance hits zero, so topping up is one click.",
          },
          expiry: {
            q: "Do credits expire?",
            a: "Not at the end of the month — unused allowance stays in your balance. Every credit, whether it came from your plan or from a pack you bought, lasts a year from the day it landed, and the balance is always spent oldest first. Almost nobody reaches that mark, and you are warned before anything lapses.",
          },
        },
      },

      data: {
        heading: "Data, privacy and security",
        items: {
          training: {
            q: "Do you train models on my data or my customers' conversations?",
            a: "No. Your content and your conversations run your agent; they do not train models. We use AI providers under no-training terms, and customer emails and phone numbers are masked before anything reaches the model, except where an order flow genuinely needs them.",
          },
          isolation: {
            q: "Is my data separated from other businesses?",
            a: "Yes — at the database level. Every business's rows are isolated by row-level security, so one account can never read another's, and every request runs bound to its own tenant. It is enforced structurally and tested on every change rather than left to careful queries.",
          },
          dpa: {
            q: "Will you sign a data processing agreement?",
            a: "Yes. When chaty handles your customers' data we act as your processor and you remain the controller, which is exactly what a written processing agreement is for. Ours covers processing on your instructions only, confidentiality, the security measures, sub-processors, and return or deletion of data when you leave. You can read the draft in the legal set — it is marked as a draft until counsel has cleared it.",
          },
        },
      },
    },

    close: {
      heading: "Ask it yourself.",
      body: "The trial comes with real credits and no card, so the questions you put to your own agent are the ones your customers will ask.",
      cta: "Start free",
      note: "Something here unclear or missing? Tell us in the dashboard — an unanswered question is a knowledge gap, and closing those is the whole product.",
    },
  },

  legal: {
    eyebrow: "Legal",
    heading: "The contract set, rendered from the repository.",
    lede: "These documents live as markdown in the codebase and are rendered here, so the text you read is the same artefact that gets reviewed and versioned — not a separate web copy that quietly drifts from it.",
    draftBadge: "Draft — not yet in effect",
    draftHeading: "These documents are not in force yet",
    draftBody:
      "They are engineering-drafted templates, published for transparency and not legal advice. They bind nobody until a qualified lawyer has reviewed them and the outstanding details are settled, and nothing here is presented as an acceptance step at sign-up while it still says this.",
    placeholderPrefix: "to be confirmed:",
    placeholderNote:
      "Marked fields — the legal entity, its registered address and the contact addresses — have not been settled yet. They are shown unresolved on purpose: guessing them on a public page would be worse than an obvious gap.",
    contentsHeading: "On this page",
    contentsLabel: "Document contents",
    versionLabel: "Version",
    backToIndex: "All legal documents",
    readDocument: "Read",
    docs: {
      terms: "The client contract: what the service is, acceptable use, the prepaid-credit terms, the AI liability guardrail, service availability, and termination.",
      privacy: "What data is collected and why, who processes it, how long it is kept, and how to exercise your rights over it.",
      dpa: "The processor agreement for your end customers' personal data: scope, sub-processors, security measures, breach notice, deletion, return and audit.",
      aiDisclosure: "The line the widget shows so a customer knows they are talking to an AI, and the transparency reasoning behind it.",
      credits: "When credits are and are not refundable, how long they last, and how to ask.",
    },
    note: "Something in here that would stop you signing? Say so before it is final — we would rather fix the document than argue about it later.",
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
