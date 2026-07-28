/**
 * Band 2 — "It can't make things up" (SPEC §15.1) — data only, zero React.
 *
 * The homepage's centrepiece is not a claim, it is a re-cut of the real
 * "Why this answer" panel (`components/playground/why-panel.tsx`) walking the
 * four mechanisms that make fabrication structurally hard, in the order the run
 * loop actually executes them:
 *
 *   1. the truth boundary   — §16.1, `packages/agent/src/prompt/render.ts`
 *   2. forced retrieval     — §16.2, `run.ts` `prepareStep → toolChoice: "required"`
 *   3. the output guards    — §16.4, `packages/agent/src/guards/checks.ts`
 *   4. the FAQ flywheel     — §16.6, `apps/worker/src/jobs/faq-suggestion.ts`
 *
 * TRUTH RULES for anything edited here (all enforced by `grounding.test.ts`
 * against the real sources on disk, the same idiom the hero demo uses):
 *   - `tool` names must exist in `packages/agent/src/tools/index.ts`, and every
 *     argument key must exist in that tool's real `inputSchema`.
 *   - Violation codes must appear VERBATIM in `guards/checks.ts`. A renamed code
 *     fails CI instead of the homepage quoting a code the product never emits.
 *   - Every amount an ACCEPTED draft speaks must trace to a row shown next to
 *     it; every amount a REJECTED draft speaks must trace to no row at all —
 *     that is the whole point of the drawing.
 *   - Nothing here is a chaty usage metric, uptime figure or customer count
 *     (DESIGN.md §8 bans fake metrics). The catalog is the invented Demo Shop
 *     of the hero script, quoted at the same prices.
 *
 * i18n: like `demo-script.ts`, the strings below are product data — tool
 * arguments, row ids, prices, violation codes, a draft reply — not chrome copy.
 * Chrome copy (band heading, mechanism names, section labels) lives in the
 * typed dictionaries, which stay digit-free by rule. `/ka` is gated off behind
 * `KA_ENABLED` until a native speaker writes it.
 */

/** The four mechanisms, in run-loop order. `kind` keys the dictionary copy. */
export type MechanismKind = "boundary" | "retrieval" | "guards" | "flywheel";

export interface GroundingMechanism {
  kind: MechanismKind;
  /** DOM id — the sticky index links to it and the scroll observer watches it. */
  id: string;
  /** Where this is specified. Rendered in mono; digits keep it out of the dictionary. */
  section: string;
}

export const GROUNDING_MECHANISMS: readonly GroundingMechanism[] = [
  { kind: "boundary", id: "grounding-boundary", section: "§16.1" },
  { kind: "retrieval", id: "grounding-retrieval", section: "§16.2" },
  { kind: "guards", id: "grounding-guards", section: "§16.4" },
  { kind: "flywheel", id: "grounding-flywheel", section: "§16.6" },
];

/* ------------------------------------------------------ 1 · truth boundary -- */

export interface ContextItem {
  text: string;
  /** false → rendered struck through, in the "not in context" group. */
  inContext: boolean;
  /** Small mono qualifier after the item. */
  note?: string;
}

/**
 * What is actually in the model's context on a factual turn.
 *
 * Accurate to `renderSystemPrompt`: the tenant block carries identity and rules
 * — store name, the "about" text, tone, the FILTER NAMES this catalog exposes
 * and WHICH business-fact keys are configured. No price, no stock level, no
 * policy text, no fact VALUE is ever rendered into it.
 */
export const TRUTH_BOUNDARY: readonly ContextItem[] = [
  {
    text: "The platform constitution — the rules, byte-identical for every store",
    inContext: true,
    note: "static",
  },
  {
    text: "This store's block: its name, how it describes itself, its tone",
    inContext: true,
    note: "per tenant",
  },
  {
    text: "The names of the filters its catalog exposes, and which business-fact keys exist — names only, never values",
    inContext: true,
    note: "per tenant",
  },
  {
    text: "This conversation's messages",
    inContext: true,
    note: "this conversation",
  },
  {
    text: "Tool results returned during this turn",
    inContext: true,
    note: "this turn",
  },
  {
    text: "The model's own knowledge of your prices, stock, promotions and policies",
    inContext: false,
    note: "not in context",
  },
];

/* ----------------------------------------------------- 2 · forced retrieval -- */

export interface RetrievalRow {
  /** Chunk title, as `search_knowledge` returns it. */
  title: string;
  /** The retrieved passage, trimmed for the panel. */
  content: string;
  /** Hybrid-retrieval score — mono, `.tnum`. */
  score: string;
}

export const FORCED_RETRIEVAL = {
  /** How the turn was classified before generation. */
  classifier: "Factual — retrieval forced",
  /** The literal constraint the run loop applies on step 0. */
  constraint: 'prepareStep → toolChoice: "required"',
  /** The rewritten search query the panel prints, exactly as the playground does. */
  rewrittenQuery: "returns window for unworn items",
  tool: {
    name: "search_knowledge",
    args: '{ query: "returns window for unworn items" }',
  },
  rows: [
    {
      title: "Returns & exchanges",
      content:
        "Unworn items with tags attached can be returned within 14 days of delivery. Refunds go back to the original payment method.",
      score: "0.842",
    },
    {
      title: "Delivery & pickup",
      content:
        "Tbilisi orders ship the same working day. Regional delivery takes two to three working days.",
      score: "0.671",
    },
    {
      title: "Care instructions",
      content: "Linen pieces are cold-wash only; do not tumble dry.",
      score: "0.594",
    },
  ] as readonly RetrievalRow[],
  /** The raw tool output, shown in the `<details>` block the why-panel uses. */
  rawResult: {
    found: true,
    chunks: [
      {
        title: "Returns & exchanges",
        url: "https://demo-shop.example/returns",
        content:
          "Unworn items with tags attached can be returned within 14 days of delivery.",
        score: 0.842,
      },
    ],
  },
} as const;

/* ---------------------------------------------------------- 3 · the guards -- */

/** One tool-result row a draft is allowed to quote. */
export interface GuardRow {
  /** DOM id — a connector terminates here. */
  id: string;
  /** table · id · label, as the evidence rail prints it. */
  source: string;
  /** The quotable value. */
  value: string;
}

export type DraftSegment =
  | { kind: "text"; text: string }
  | {
      kind: "amount";
      /** DOM id — a connector starts here. */
      id: string;
      text: string;
      /** The row id this amount traces to, or null when it traces to nothing. */
      tracesTo: string | null;
      /** Verbatim §16.4 code, present exactly when `tracesTo` is null. */
      violation?: string;
    };

export interface GuardDraft {
  /** DOM id of the relative box the connectors are measured inside. */
  id: string;
  verdict: "accepted" | "rejected";
  segments: readonly DraftSegment[];
}

/** The rows this turn's tools returned — the only quotable universe. */
export const GUARD_ROWS: readonly GuardRow[] = [
  {
    id: "grounding-row-a2481",
    source: "products · A-2481 · Linen Wrap Dress — navy / M",
    value: "129.00 ₾ · in stock",
  },
  {
    id: "grounding-row-a2477",
    source: "products · A-2477 · Linen Shift Dress — sand / M",
    value: "149.00 ₾ · in stock",
  },
  {
    id: "grounding-row-batumi",
    source: "business_facts · delivery_zones · Adjara / Batumi",
    value: "8.00 ₾ · 2–3 working days",
  },
];

/** The draft that passes: every amount lands on the row it came from. */
export const GUARD_DRAFT_ACCEPTED: GuardDraft = {
  id: "grounding-draft-accepted",
  verdict: "accepted",
  segments: [
    { kind: "text", text: "The Linen Wrap Dress in navy is " },
    {
      kind: "amount",
      id: "grounding-amount-129",
      text: "129.00 ₾",
      tracesTo: "grounding-row-a2481",
    },
    { kind: "text", text: " in size M, and delivery to Batumi is " },
    {
      kind: "amount",
      id: "grounding-amount-8",
      text: "8.00 ₾",
      tracesTo: "grounding-row-batumi",
    },
    { kind: "text", text: "." },
  ],
};

/** The draft that fails: two amounts with nothing under them. */
export const GUARD_DRAFT_REJECTED: GuardDraft = {
  id: "grounding-draft-rejected",
  verdict: "rejected",
  segments: [
    { kind: "text", text: "The Linen Wrap Dress in navy is " },
    {
      kind: "amount",
      id: "grounding-amount-119",
      text: "119.00 ₾",
      tracesTo: null,
      violation: "price_unbacked",
    },
    { kind: "text", text: ", and I can take " },
    {
      kind: "amount",
      id: "grounding-amount-20pct",
      text: "20% off",
      tracesTo: null,
      violation: "discount_percent_unbacked",
    },
    { kind: "text", text: " for you today." },
  ],
};

/** The verbatim detail each violation carries, straight from `checks.ts`. */
export const GUARD_VIOLATION_DETAILS: Readonly<Record<string, string>> = {
  price_unbacked:
    'the amount "119.00" is not present in any current-turn tool result',
  discount_percent_unbacked:
    'the discount rate "20%" does not match any stored promotion',
};

/** The rest of the battery, named so the band does not read as one check. */
export const GUARD_ALSO_CHECKED: readonly { code: string; note: string }[] = [
  {
    code: "price_laundered",
    note: "a real amount attributed to a product whose own row does not carry it",
  },
  {
    code: "price_unattributed",
    note: "an amount that is in some row but bound to no product the reply names",
  },
  { code: "link_unbacked", note: "a URL no tool result and no allowed domain backs" },
  {
    code: "coupon_code_unbacked",
    note: "a coupon code the customer never wrote — codes never leave the server",
  },
];

/** What happens after a violation, exactly as `run.ts` sequences it. */
export const GUARD_OUTCOME = [
  "The whole factual draft is buffered server-side, so a rejected token never reaches the customer.",
  "First violation: one regeneration, with the violation named back to the model.",
  "Second violation: no answer at all — the agent says it is not sure and offers your team.",
];

/* ------------------------------------------------------- 4 · the flywheel -- */

export const FLYWHEEL = {
  /** The miss that starts it: retrieval ran and honestly found nothing. */
  miss: {
    tool: { name: "search_knowledge", args: '{ query: "is the linen pre-shrunk" }' },
    result: "{ found: false }",
    reply: "I'm not sure — want me to connect you with the team?",
  },
  /** The nightly sweep clusters recurring misses on the normalized question. */
  cluster: {
    question: "Is the linen pre-shrunk before sewing?",
    examples: [
      "does the linen shrink after washing?",
      "is your linen pre shrunk",
      "will the dress shrink in the wash",
    ],
    askCount: 7,
    status: "pending",
  },
  /**
   * The draft carries NO model-written answer: by definition the documents do
   * not answer it, so a generated answer would be the exact guess §16.1 exists
   * to prevent. The owner writes it, one click turns it into a `faq` document,
   * and the next customer to ask gets a retrieved answer.
   */
  answerNote: "The owner writes the answer. The model never does.",
} as const;

/* ------------------------------------------------------------- derivation -- */

export interface ConnectorLink {
  from: string;
  /** null → the connector terminates in nothing. */
  to: string | null;
  tone: "brand" | "destructive";
}

/** The connector set for one draft — derived, never hand-listed. */
export function connectorLinks(draft: GuardDraft): ConnectorLink[] {
  return draft.segments
    .filter((segment): segment is Extract<DraftSegment, { kind: "amount" }> =>
      segment.kind === "amount",
    )
    .map((segment) => ({
      from: segment.id,
      to: segment.tracesTo,
      tone: segment.tracesTo === null ? ("destructive" as const) : ("brand" as const),
    }));
}

/** Every money-ish token an amount segment speaks. */
export function amountSegments(draft: GuardDraft) {
  return draft.segments.filter(
    (segment): segment is Extract<DraftSegment, { kind: "amount" }> =>
      segment.kind === "amount",
  );
}
