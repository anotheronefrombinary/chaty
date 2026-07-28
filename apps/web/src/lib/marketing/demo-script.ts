/**
 * The scripted hero demo (SPEC §15.1) — data only, zero React, zero DOM.
 *
 * WHY A SCRIPT AND NOT A RECORDING: the homepage must show the machinery, not
 * just the chat. Every agent turn below carries the REAL tool it would call,
 * the rows that tool returned, and the §16.4 guard stamp — and the last beat is
 * a deliberate refusal, because "I'm not sure" is the feature we are selling.
 *
 * TRUTH RULES for anything edited here:
 *   - `tool.name` must be a real tool from `packages/agent/src/tools/index.ts`
 *     (unit-tested against that file — a renamed tool fails CI, not the page).
 *   - `tool.args` may only use keys that tool's real `inputSchema` declares
 *     (also unit-tested against that file). Inventing an argument here would
 *     advertise a capability the product does not have — e.g. a delivery fee
 *     that varies with the order subtotal: `computeDelivery(tenantId,
 *     destination)` resolves a zone and nothing else.
 *   - Every number a turn quotes must appear in a row that turn `cites`. That
 *     mirrors the production guard: an amount with no backing row is
 *     `price_unbacked` and never reaches a customer.
 *   - The agent NEVER speaks a coupon code. `listActivePromotionSummaries`
 *     returns `{name, type, summary, hasCode}` — the code value never leaves
 *     the server, and the sanctioned flow is the customer supplying the code
 *     for `preview_order` to validate. The promo beat demonstrates exactly
 *     that, because the demo has to be a behaviour the agent can actually do.
 *   - The transcript is a SCRIPTED EXAMPLE on an invented Demo Shop catalog. It
 *     is labelled as such in the console chrome. No chaty usage metric, uptime
 *     figure or customer count appears anywhere (DESIGN.md §8 bans fake metrics).
 *
 * Timing is DERIVED, never hand-authored: `stageDelays()` turns the script into
 * the `--turn-delay` custom properties the pure-CSS staging reads, so nobody can
 * desynchronise a transcript turn from its evidence row by editing one number.
 *
 * i18n: English only for now. These strings are product data (prices, row ids,
 * tool arguments), not chrome copy — the dictionaries stay digit-free by rule —
 * and `/ka` is gated off behind `KA_ENABLED` until a native speaker writes it.
 */

export type DemoRole = "customer" | "agent";

/** One row a tool returned — the thing an answer is allowed to quote. */
export interface DemoToolRow {
  /** Where it came from: table + id + human label. Rendered in mono. */
  source: string;
  /** The quotable value (price, fee, window, stock). */
  value: string;
  /** Retrieval score, for the tools that rank. Omitted for exact lookups. */
  score?: string;
}

/** A tool call as the evidence rail shows it. */
export interface DemoToolCall {
  /** MUST match a tool key in `packages/agent/src/tools/index.ts`. */
  name: string;
  /** Compact argument summary — what the agent asked for. */
  args: string;
  /** What came back. May legitimately be empty: that is the refusal beat. */
  rows: DemoToolRow[];
  /** Shown instead of rows when the tool honestly found nothing. */
  emptyNote?: string;
}

export interface DemoTurn {
  role: DemoRole;
  text: string;
  /** Agent turns only: the tool this turn ran before answering. */
  tool?: DemoToolCall;
  /** Indices into `tool.rows` — every quoted amount traces to one of these. */
  cites?: number[];
  /** The guard stamp the evidence rail prints under the rows. */
  guard?: string;
}

/* ---------------------------------------------------------------- timing -- */

/** Base typing speed, ms per character. */
export const MS_PER_CHAR = 18;
/** A turn never stages faster than this… */
export const TYPING_MIN_MS = 400;
/** …nor slower than this, however long the message. */
export const TYPING_MAX_MS = 1800;
/** Customers type into a widget; they read less and send shorter. */
export const CUSTOMER_SPEED = 0.6;
/** Breathing room after a turn lands, so the eye can follow the rail. */
export const READ_GAP_MS = 500;
/** Budget for the whole loop — past this the hero stops being a hero. */
export const MAX_TOTAL_MS = 14_000;

function clamp(min: number, value: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** How long this turn occupies the stage. Pure function of the text. */
export function typingMs(turn: DemoTurn): number {
  const base = clamp(TYPING_MIN_MS, turn.text.length * MS_PER_CHAR, TYPING_MAX_MS);
  return Math.round(turn.role === "customer" ? base * CUSTOMER_SPEED : base);
}

/**
 * Cumulative start offset for every turn — the `--turn-delay` each staged
 * element gets. Strictly increasing by construction (every step adds a positive
 * typing duration plus the read gap).
 */
export function stageDelays(turns: readonly DemoTurn[]): number[] {
  const delays: number[] = [];
  let cursor = 0;
  for (const turn of turns) {
    delays.push(cursor);
    cursor += typingMs(turn) + READ_GAP_MS;
  }
  return delays;
}

/** Wall-clock length of the sequence: last turn's start + its own duration. */
export function totalMs(turns: readonly DemoTurn[]): number {
  if (turns.length === 0) return 0;
  const delays = stageDelays(turns);
  const last = turns.length - 1;
  return delays[last]! + typingMs(turns[last]!);
}

/* ---------------------------------------------------------------- script -- */

/**
 * Four exchanges: a priced answer, a promotion, a server-computed delivery fee,
 * and the refusal. The Demo Shop catalog is invented but internally consistent —
 * the same rows back every amount that is spoken.
 */
export const DEMO_SCRIPT: readonly DemoTurn[] = [
  {
    role: "customer",
    text: "Do you have the linen dress in navy, size M?",
  },
  {
    role: "agent",
    text: "The Linen Wrap Dress in navy is in stock in M — 129.00 ₾.",
    tool: {
      name: "search_products",
      args: '{ query: "linen dress navy", inStockOnly: true }',
      rows: [
        {
          source: "products · A-2481 · Linen Wrap Dress — navy / M",
          value: "129.00 ₾ · in stock",
          score: "0.912",
        },
        {
          source: "products · A-2477 · Linen Shift Dress — sand / M",
          value: "149.00 ₾ · in stock",
          score: "0.804",
        },
      ],
    },
    cites: [0],
    guard: "price verified against catalog row A-2481",
  },
  {
    role: "customer",
    text: "Any deal if I take two?",
  },
  {
    role: "agent",
    text:
      "Two dresses trigger buy 2, get 1 at 50% off. There is also 10% off orders over " +
      "200.00 ₾, but I never see its code — send me yours and I’ll check it on the order preview.",
    tool: {
      name: "get_active_promotions",
      args: "{ } · effective now",
      rows: [
        {
          source: "promotions · P-14 · Buy two dresses, get one half price",
          value: "buy 2 get 1 at 50% off · auto-applied · until 2026-08-31",
        },
        {
          source: "promotions · P-22 · Summer cart deal",
          value: "10% off orders over 200.00 ₾ · hasCode: true · code withheld",
        },
      ],
    },
    cites: [0, 1],
    guard: "discounts backed by promotion rows; coupon codes never leave the server",
  },
  {
    role: "customer",
    text: "How much is delivery to Batumi?",
  },
  {
    role: "agent",
    text: "Delivery to Batumi is 8.00 ₾, two to three working days.",
    tool: {
      name: "compute_delivery",
      args: '{ destination: "Batumi" }',
      rows: [
        {
          source: "business_facts · delivery_zones · Adjara / Batumi",
          value: "8.00 ₾ · 2–3 working days",
        },
      ],
    },
    cites: [0],
    guard: "amount recomputed on the server, never by the model",
  },
  {
    role: "customer",
    text: "Is the linen pre-shrunk before sewing?",
  },
  {
    role: "agent",
    text: "I’m not sure — want me to connect you with the team?",
    tool: {
      name: "search_knowledge",
      args: '{ query: "linen pre-shrunk before sewing" }',
      rows: [],
      emptyNote: "no chunk cleared the relevance floor",
    },
    guard: "nothing backed an answer, so there was no answer to give",
  },
];
