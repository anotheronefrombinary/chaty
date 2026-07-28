/**
 * Homepage bands 1 (fact rail), 3 (capability ledger), 4 (setup rail) and
 * 6 (the romanization proof) — product data only, zero React, zero DOM.
 *
 * Same contract as `demo-script.ts` / `grounding.ts`: everything checkable in
 * here is checked by `home.test.ts` against the real sources on disk, so a
 * renamed platform, a changed dormancy rule or an edited embed snippet fails CI
 * instead of the homepage advertising something the product does not do.
 *
 * TRUTH RULES for anything edited below:
 *   - Numerals live HERE, never in the dictionaries (the i18n rule): the rail's
 *     numbers are derived from the real platform lists, so a fourth store
 *     integration changes the page by changing this file, not by a copy edit.
 *   - `LIVE_CHANNELS` is what a customer can reach today. WhatsApp, Messenger
 *     and Instagram are BUILT and DORMANT behind Meta App Review
 *     (`isDormantChannel()` is true for every non-telegram platform); they are
 *     labelled "Built — waiting on Meta App Review", never "coming soon".
 *   - No chaty usage metric, uptime figure or customer count anywhere
 *     (DESIGN.md §8 bans fake metrics). Every number here is a property of the
 *     product, not a claim about its adoption.
 *   - The romanization proof is CHARACTER-LEVEL transliteration, not
 *     translation. See ROMANIZATION_PROOFS.
 *
 * Client-safe by construction: no `@chaty/core` import (that barrel chains to
 * `@chaty/db` → `pg`), only the dependency-free `lib/widget/embed`.
 */

import { embedSnippet } from "@/lib/widget/embed";

import { DEMO_SCRIPT, type DemoTurn } from "./demo-script";

/* --------------------------------------------------------- band 1 · facts -- */

/**
 * One AI reply reserves exactly one credit — `lib/chat/reservation.ts` does
 * `credit_balance - 1` and writes a single `ai_reply` ledger row.
 */
export const CREDITS_PER_REPLY = 1;

/**
 * A human reply costs nothing: takeover pauses the agent BEFORE the reservation
 * runs (`lib/chat/handler.ts`), so no ledger row is ever written for it.
 */
export const CREDITS_PER_HUMAN_REPLY = 0;

/** Catalog-sync platforms that ship today (mirrors core's INTEGRATION_PLATFORMS). */
export const STORE_SYNC_PLATFORMS = ["woocommerce", "shopify", "cscart"] as const;

/** Channels a customer can actually reach the agent on today. */
export const LIVE_CHANNELS = ["widget", "telegram"] as const;

/**
 * Built, wired end to end, and dormant behind Meta App Review — exactly the
 * platforms `isDormantChannel()` returns true for.
 */
export const DORMANT_CHANNELS = ["whatsapp", "messenger", "instagram"] as const;

export type HomeFactKey =
  | "creditPerReply"
  | "humanReply"
  | "storeSyncs"
  | "liveChannels";

export interface HomeFact {
  key: HomeFactKey;
  /** The numeral, rendered in `.tnum`. Derived — never hand-typed twice. */
  value: string;
  /** Platform ids the statement is about; rendered via the shared label maps. */
  detail: readonly string[];
}

export const HOME_FACTS: readonly HomeFact[] = [
  { key: "creditPerReply", value: String(CREDITS_PER_REPLY), detail: [] },
  { key: "humanReply", value: String(CREDITS_PER_HUMAN_REPLY), detail: [] },
  {
    key: "storeSyncs",
    value: String(STORE_SYNC_PLATFORMS.length),
    detail: STORE_SYNC_PLATFORMS,
  },
  {
    key: "liveChannels",
    value: String(LIVE_CHANNELS.length),
    detail: LIVE_CHANNELS,
  },
];

/* ------------------------------------------------------- band 3 · ledger -- */

export type LedgerRowKey =
  | "grounded"
  | "catalog"
  | "orders"
  | "takeover"
  | "sync"
  | "knowledge"
  | "playground";

export interface LedgerRow {
  key: LedgerRowKey;
  /**
   * "Where it runs" — product surfaces, deliberately untranslated proper nouns
   * (Widget, Telegram, Inbox, Playground are the §7 vocabulary).
   */
  where: string;
}

/** Everything in this list is SHIPPED and reachable by a customer today. */
export const LEDGER_ROWS: readonly LedgerRow[] = [
  { key: "grounded", where: "Widget · Telegram" },
  { key: "catalog", where: "Widget · Telegram" },
  { key: "orders", where: "Widget · Telegram" },
  { key: "takeover", where: "Inbox · Telegram" },
  { key: "sync", where: "WooCommerce · Shopify · CS-Cart" },
  { key: "knowledge", where: "Knowledge · ingest queue" },
  { key: "playground", where: "Playground" },
];

export interface PendingLedgerRow {
  /** A channel platform id — labelled through the shared CHANNEL_LABELS map. */
  platform: (typeof DORMANT_CHANNELS)[number];
  where: string;
}

/**
 * The demoted group. Built — the connect flow, the webhooks and the send path
 * all exist — and waiting on Meta App Review before Meta will deliver messages.
 */
export const PENDING_LEDGER_ROWS: readonly PendingLedgerRow[] =
  DORMANT_CHANNELS.map((platform) => ({ platform, where: "Meta Graph API" }));

/* -------------------------------------------------------- band 4 · setup -- */

/** The page the ingest beat shows being pointed at (the invented Demo Shop). */
export const INGEST_EXAMPLE_URL = "https://demo-shop.ge/shipping-and-returns";

/**
 * The placeholder public key in the install snippet. Shaped like a real one
 * (`pk_[A-Za-z0-9_]+`, the pattern `embedSnippet` documents) and obviously not
 * a live key.
 */
export const EMBED_DEMO_KEY = "pk_your_widget_key";

/**
 * The LITERAL install snippet, rendered by the same function the settings page
 * and the onboarding email use — never a re-typed approximation of it. Read at
 * render time so it follows `NEXT_PUBLIC_APP_URL`.
 */
export function marketingEmbedSnippet(): string {
  return embedSnippet(EMBED_DEMO_KEY);
}

/**
 * The middle beat re-uses the hero script's first grounded answer, so the two
 * bands quote the same product at the same price by construction rather than by
 * discipline. It is the first agent turn that actually ran a tool.
 */
export const WHY_BEAT_TURN: DemoTurn = DEMO_SCRIPT.find(
  (turn): turn is DemoTurn => turn.role === "agent" && turn.tool !== undefined,
)!;

/** The customer question that turn answered (the turn immediately before it). */
export const WHY_BEAT_QUESTION: string =
  DEMO_SCRIPT[DEMO_SCRIPT.indexOf(WHY_BEAT_TURN) - 1]?.text ?? "";

/* ----------------------------------------------------- band 6 · Georgian -- */

/**
 * The romanization proof (migration 0019 — `chaty_romanize`,
 * `products.search_latin`, `chunks.search_latin`, `chaty_search_tsquery`).
 *
 * ⚠️ READ THIS BEFORE EDITING. What ships is CHARACTER-LEVEL romanization, NOT
 * translation. `chaty_romanize` transliterates Georgian letters to Latin ones
 * (ღ→gh, შ→sh, ჩ→ch, ც→ts, ხ→kh, and a 1:1 table for the rest) and BOTH sides —
 * the stored catalog text and the customer's query — go through it, so they
 * meet in one Latin index. A Georgian word therefore matches its own Latin
 * spelling and vice versa.
 *
 * It does NOT know that ჩექმები means "boots". Showing a Georgian word matching
 * an unrelated English product name would be a false capability claim, and
 * `home.test.ts` fails the build if any pair here stops transliterating to the
 * token it claims (the mapping is parsed out of the migration itself).
 */
export interface RomanizationQuery {
  /** Exactly what the customer types. */
  typed: string;
  /** chaty_romanize(typed) — the tsquery token, prefix-matched. */
  latin: string;
}

export interface RomanizationProof {
  /** Exactly how the name is stored in `products.name`. */
  catalog: string;
  /** chaty_romanize(catalog) — what lands in `products.search_latin`. */
  catalogLatin: string;
  /** Which way round the scripts fall, for the caption. */
  direction: "georgianCatalog" | "latinCatalog";
  queries: readonly RomanizationQuery[];
}

export const ROMANIZATION_PROOFS: readonly RomanizationProof[] = [
  {
    catalog: "ბამბის კაბა",
    catalogLatin: "bambis kaba",
    direction: "georgianCatalog",
    queries: [
      { typed: "kaba", latin: "kaba" },
      { typed: "კაბა", latin: "kaba" },
    ],
  },
  {
    catalog: "Zara denim jacket",
    catalogLatin: "zara denim jacket",
    direction: "latinCatalog",
    queries: [{ typed: "ზარა", latin: "zara" }],
  },
];
