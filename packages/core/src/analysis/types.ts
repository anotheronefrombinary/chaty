/**
 * AI conversation-analysis contracts (SPEC §11.4).
 *
 * An idle conversation (~10 min after the last message) is summarized by a
 * CHEAP model on the PLATFORM's own dime (the internal LiteLLM key, never the
 * tenant's virtual key, never a credit deduction — §5.4/§14.2). The result —
 * summary, detected intent, sentiment, and grounded products mentioned — is
 * stored on the conversation and powers the owner dashboard ("top questions",
 * "leads captured", "unhappy conversations").
 *
 * Split of responsibilities (mirrors the §16 truth boundary):
 *  - the model (or the deterministic mock/heuristic) produces the SUBJECTIVE
 *    fields only: { summary, intent, sentiment } (see ConversationAnalyzer);
 *  - `products_mentioned` is NOT trusted from the model — a model-supplied
 *    product_id would be an unvalidated foreign key (same rule as create_order,
 *    §11.3). analyzeConversation derives it in CODE by matching the tenant's
 *    real catalog names against the transcript, so every id is a genuine
 *    product of that tenant.
 */

/**
 * The closed intent vocabulary the analyzer labels each conversation with.
 * Fixed so the dashboard "intents rollup" groups cleanly (a free-text intent
 * would fragment into synonyms). The model is instructed to pick exactly one;
 * an unknown/garbage label falls back to "other".
 */
export const ANALYSIS_INTENTS = [
  "product_inquiry",
  "pricing",
  "order_placement",
  "order_status",
  "delivery",
  "returns_refund",
  "support",
  "complaint",
  "greeting",
  "other",
] as const;
export type AnalysisIntent = (typeof ANALYSIS_INTENTS)[number];

/**
 * Intents that mark a conversation as a captured LEAD (buying interest) for the
 * §11.4 "leads captured" dashboard metric. Kept as the single source of truth
 * consumed by both the analytics rollup and its tests.
 */
export const BUYING_INTENTS = [
  "product_inquiry",
  "pricing",
  "order_placement",
  "order_status",
] as const satisfies readonly AnalysisIntent[];

export function isBuyingIntent(intent: string): boolean {
  return (BUYING_INTENTS as readonly string[]).includes(intent);
}

export const ANALYSIS_SENTIMENTS = ["positive", "neutral", "negative"] as const;
export type AnalysisSentiment = (typeof ANALYSIS_SENTIMENTS)[number];

/**
 * A grounded product reference: a REAL (product_id, name) pair of the tenant's
 * catalog whose name appeared in the transcript. Never derived from model
 * output — see the module note.
 */
export interface ProductMention {
  productId: string;
  name: string;
}

/** The subjective fields the analyzer (model or heuristic) produces. */
export interface AnalysisFields {
  /** ≤1-2 sentence recap of what the customer wanted and how it went. */
  summary: string;
  intent: AnalysisIntent;
  sentiment: AnalysisSentiment;
}

/** The full record stored on the conversation (subjective fields + grounded products). */
export interface StoredAnalysis extends AnalysisFields {
  productsMentioned: ProductMention[];
}

/** One transcript turn handed to the analyzer (tool rows and empty content dropped). */
export interface AnalysisMessage {
  role: "user" | "assistant";
  content: string;
}

/**
 * The pluggable analyzer. @chaty/core ships only the deterministic heuristic
 * (heuristicAnalyzer) so its tests need no model; the worker injects a
 * model-backed one built on @chaty/agent's internal key (avoiding the
 * core→agent circular dependency). Implementations MUST be deterministic under
 * the mock provider and MUST never throw — a model/parse failure falls back to
 * the heuristic.
 */
export interface ConversationAnalyzer {
  analyze(input: { messages: AnalysisMessage[] }): Promise<AnalysisFields>;
}

/** Why analyzeConversation did (or did not) write. */
export type AnalysisOutcomeStatus =
  | "analyzed"
  | "skipped_missing"
  | "skipped_playground"
  | "skipped_empty"
  | "skipped_unchanged";

export interface AnalysisOutcome {
  status: AnalysisOutcomeStatus;
  /** Present only when status === "analyzed". */
  analysis?: StoredAnalysis;
}

/** Cap the transcript handed to the model — bounds prompt cost on long threads. */
export const ANALYSIS_MAX_MESSAGES = 40;

/** Product names shorter than this are ignored when matching the catalog (avoids "S"/"M" noise). */
export const MIN_PRODUCT_NAME_LEN = 3;

/** Max grounded product mentions stored per conversation. */
export const MAX_PRODUCTS_MENTIONED = 20;
