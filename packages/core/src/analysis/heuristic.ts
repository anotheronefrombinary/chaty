/**
 * Deterministic, model-free conversation analysis (SPEC §11.4).
 *
 * This is the analyzer @chaty/core ships and the fallback every model-backed
 * analyzer degrades to: under MODEL_PROVIDER=mock the whole analysis path is
 * exercised with ZERO LLM cost or key (mirrors the run-loop's heuristicClassify
 * and the fake-embeddings belt), and under a real provider a model/parse
 * failure lands here instead of throwing into the sweep.
 *
 * Its "intelligence" is a fixed keyword table over the customer's turns — the
 * labels are exact and repeatable, not smart. It produces ONLY the subjective
 * fields { summary, intent, sentiment }; grounded products_mentioned is derived
 * separately in analyzeConversation from the real catalog.
 */
import {
  ANALYSIS_MAX_MESSAGES,
  type AnalysisFields,
  type AnalysisIntent,
  type AnalysisMessage,
  type AnalysisSentiment,
} from "./types";

// Intent lexicon, checked in priority order (most specific first). A conversation
// that trips several buckets takes the earliest — complaints and order-status
// questions outrank a generic product inquiry.
const INTENT_RULES: Array<{ intent: AnalysisIntent; re: RegExp }> = [
  {
    intent: "complaint",
    re: /\b(angry|furious|terrible|awful|worst|useless|unacceptable|ridiculous|scam|disappointed|never again|complaint|complain|broken|damaged|defective|not working|doesn'?t work)\b/i,
  },
  {
    intent: "order_status",
    re: /\b(order status|where(?:'| i)?s my order|track(?:ing)?|order number|my order|has my order|when will (?:my|it|the order) (?:arrive|ship|come))\b/i,
  },
  {
    intent: "returns_refund",
    re: /\b(return|returns|refund|exchange|money back|warranty|cancel (?:my|the) order|send it back)\b/i,
  },
  {
    intent: "order_placement",
    re: /\b(place an order|check ?out|add to (?:cart|basket)|i(?:'| wi)?ll take (?:it|two|the)|i want to (?:buy|order)|can i (?:buy|order|purchase))\b/i,
  },
  {
    intent: "delivery",
    re: /\b(deliver|delivery|delivered|shipping|ship to|dispatch|courier|how long.*(?:arrive|deliver|ship))\b/i,
  },
  {
    intent: "pricing",
    re: /\b(price|prices|pricing|cost|costs|how much|discount|cheap|expensive|quote|budget)\b|[$€₾£]/i,
  },
  {
    intent: "product_inquiry",
    re: /\b(do you (?:have|sell|carry)|looking for|in stock|out of stock|available|availability|product|recommend|which (?:one|model|size)|show me|size|colou?r|material|specs?)\b/i,
  },
  {
    intent: "support",
    re: /\b(help|issue|problem|support|question|how do i|how can i|set ?up|install|configure|account|login|log in|password)\b/i,
  },
];

const GREETING_ONLY_RE =
  /^\s*(hi+|hey+|hello+|yo|hiya|good (?:morning|afternoon|evening)|thanks(?: a lot| so much)?|thank you|thx|ty|cheers|bye|goodbye)(?:\s+(?:there|team|guys|everyone|all|folks))?\b[\s!.,?'’-]*$/i;

const POSITIVE_RE =
  /\b(thanks|thank you|great|awesome|perfect|excellent|amazing|wonderful|love (?:it|this)|fantastic|helpful|appreciate|brilliant)\b/i;

const NEGATIVE_RE =
  /\b(angry|furious|bad|hate|awful|terrible|worst|frustrat\w*|disappointed|unhappy|annoyed|useless|broken|damaged|defective|refund me|not working|doesn'?t work|scam|ridiculous|unacceptable|never again)\b/i;

/** Human label for the summary line. */
const INTENT_LABEL: Record<AnalysisIntent, string> = {
  product_inquiry: "Product inquiry",
  pricing: "Pricing question",
  order_placement: "Order placement",
  order_status: "Order status",
  delivery: "Delivery question",
  returns_refund: "Return / refund",
  support: "Support request",
  complaint: "Complaint",
  greeting: "Greeting",
  other: "General inquiry",
};

function userText(messages: AnalysisMessage[]): string {
  return messages
    .filter((m) => m.role === "user")
    .map((m) => m.content)
    .join("\n");
}

function classifyIntent(messages: AnalysisMessage[]): AnalysisIntent {
  const text = userText(messages);
  if (text.trim() === "") return "other";
  for (const rule of INTENT_RULES) {
    if (rule.re.test(text)) return rule.intent;
  }
  // No topical hit: a pure greeting is "greeting", anything else "other".
  const onlyGreetings = messages
    .filter((m) => m.role === "user")
    .every((m) => GREETING_ONLY_RE.test(m.content.trim()));
  return onlyGreetings ? "greeting" : "other";
}

function classifySentiment(messages: AnalysisMessage[]): AnalysisSentiment {
  const text = userText(messages);
  if (NEGATIVE_RE.test(text)) return "negative";
  if (POSITIVE_RE.test(text)) return "positive";
  return "neutral";
}

/** First non-empty customer line, collapsed and clipped for the summary. */
function firstQuestion(messages: AnalysisMessage[]): string {
  const first = messages.find((m) => m.role === "user" && m.content.trim() !== "");
  const collapsed = (first?.content ?? "").replace(/\s+/g, " ").trim();
  return collapsed.length > 160 ? `${collapsed.slice(0, 157)}…` : collapsed;
}

function buildSummary(intent: AnalysisIntent, messages: AnalysisMessage[]): string {
  const label = INTENT_LABEL[intent];
  const q = firstQuestion(messages);
  if (q === "") return `${label} from the customer.`;
  return `${label}: “${q}”`;
}

/**
 * Deterministically analyze a transcript. Only the last ANALYSIS_MAX_MESSAGES
 * turns are considered (matches the model path's window). Never throws.
 */
export function heuristicAnalyze(messages: AnalysisMessage[]): AnalysisFields {
  const windowed = messages.slice(-ANALYSIS_MAX_MESSAGES);
  const intent = classifyIntent(windowed);
  const sentiment = classifySentiment(windowed);
  return {
    intent,
    sentiment,
    summary: buildSummary(intent, windowed),
  };
}

/** The default ConversationAnalyzer: a thin async wrapper over heuristicAnalyze. */
export const heuristicAnalyzer = {
  analyze({ messages }: { messages: AnalysisMessage[] }): Promise<AnalysisFields> {
    return Promise.resolve(heuristicAnalyze(messages));
  },
};
