/**
 * Returning-customer memory (SPEC §14.3).
 *
 * `end_users.memory_summary` is a ≤150-token rolling summary of ONE end_user
 * across all of their conversations with a tenant. The idle-analysis job (which
 * already summarizes each finished conversation, §11.4) folds each freshly
 * analyzed conversation into that rolling summary via a MemorySummarizer, and
 * the run loop prepends "Known customer context: …" to the system prompt when a
 * recognized (anon_id-matched) visitor returns.
 *
 * Split of responsibilities, mirroring the ConversationAnalyzer belt:
 *  - @chaty/core ships ONLY the deterministic `heuristicMemorySummarizer` so its
 *    tests need no model (and MODEL_PROVIDER=mock stays fully deterministic);
 *  - the worker injects a model-backed summarizer built on the INTERNAL LiteLLM
 *    key (§5.4/§14.2 — platform cost, 0 credits), avoiding a core→agent circular
 *    dependency. Implementations MUST never throw — a failure falls back to the
 *    heuristic so the analysis sweep is never broken by memory.
 *
 * Groundedness note (§16.1): this memory is CONTEXT about the customer (what
 * they asked / bought), never business facts. The run loop frames it as
 * lower-priority background, so it can never override the constitution or the
 * grounding requirement.
 *
 * Privacy (§14.6): the summary lives on the end_users row and is therefore wiped
 * by the erasure/retention deletion path (cascade) with the rest of that
 * person's data, and is gated by a per-tenant toggle (settings.memory_enabled).
 */
import {
  ANALYSIS_MAX_MESSAGES,
  type AnalysisMessage,
} from "./types";

/**
 * ~150 tokens ≈ 600 characters (English ~4 chars/token). Hard cap applied to
 * every stored summary so a runaway model reply can never bloat the prompt the
 * memory is prepended into.
 */
export const MEMORY_MAX_CHARS = 600;

/**
 * Per-tenant toggle key (settings jsonb). Default ON: returning-customer
 * recognition is a product feature (§14.3), gated by this flag + erasure.
 */
export const MEMORY_ENABLED_SETTING = "memory_enabled";

/** True unless the tenant has explicitly set settings.memory_enabled = false. */
export function isMemoryEnabled(
  settings: Record<string, unknown> | null | undefined,
): boolean {
  if (!settings) return true;
  return settings[MEMORY_ENABLED_SETTING] !== false;
}

/** The inputs handed to the summarizer to roll a customer's memory forward. */
export interface MemorySummaryInput {
  /** The customer's existing rolling summary (null for a first-time analysis). */
  priorSummary: string | null;
  /** The customer's known display name, if captured (helps anchor the summary). */
  name: string | null;
  /** This conversation's transcript turns (oldest→newest, content-bearing only). */
  messages: AnalysisMessage[];
  /** This conversation's freshly computed one-line analysis summary (§11.4). */
  conversationSummary: string;
}

/**
 * Rolls a returning customer's memory forward. Deterministic under the mock
 * provider; the worker's model-backed implementation compresses to ≤150 tokens.
 * MUST NOT throw and MUST return a string within MEMORY_MAX_CHARS.
 */
export interface MemorySummarizer {
  summarize(input: MemorySummaryInput): Promise<string>;
}

/** The system prompt for the cheap model-backed rolling-summary call. */
export const MEMORY_SYSTEM =
  "You maintain a concise CRM memory of a RETURNING customer across their chats with a shop. " +
  "Given the PRIOR memory (may be empty) and the latest conversation, produce an UPDATED rolling " +
  "summary of at most 150 tokens (2-3 short sentences). Keep durable, useful facts: the customer's " +
  "name if known, what products/topics they care about, past orders or issues, and stated preferences. " +
  "Drop greetings, one-off small talk, and anything ephemeral. Do NOT invent facts. Write it as " +
  "plain notes for a shop owner, in the third person. Output ONLY the summary text — no preamble, " +
  "no labels, no quotes.";

/** Collapse whitespace and clamp to the ≤150-token budget (never mid-word ellipsis noise). */
export function clampMemory(text: string): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed.length <= MEMORY_MAX_CHARS) return collapsed;
  const cut = collapsed.slice(0, MEMORY_MAX_CHARS - 1);
  const lastSpace = cut.lastIndexOf(" ");
  return `${(lastSpace > MEMORY_MAX_CHARS * 0.6 ? cut.slice(0, lastSpace) : cut).trimEnd()}…`;
}

/** Render the transcript (last N turns) as role-prefixed lines for the model. */
export function buildMemoryPrompt(input: MemorySummaryInput): string {
  const transcript = input.messages
    .slice(-ANALYSIS_MAX_MESSAGES)
    .map((m) => `${m.role === "assistant" ? "Assistant" : "Customer"}: ${m.content}`)
    .join("\n");
  const prior = input.priorSummary?.trim()
    ? input.priorSummary.trim()
    : "(none — first recorded conversation)";
  const name = input.name?.trim() ? input.name.trim() : "(unknown)";
  return `Customer name: ${name}\n\nPrior memory:\n${prior}\n\nLatest conversation:\n${transcript}`;
}

/** First non-empty customer line, collapsed and clipped — the topical anchor. */
function latestCustomerQuestion(messages: AnalysisMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m && m.role === "user" && m.content.trim() !== "") {
      const collapsed = m.content.replace(/\s+/g, " ").trim();
      return collapsed.length > 160 ? `${collapsed.slice(0, 157)}…` : collapsed;
    }
  }
  return "";
}

/**
 * Deterministic, model-free rolling summary — the default and the fallback.
 * Folds the latest conversation's topic into the prior memory: "Recently: …"
 * carries the newest interest, prior notes trail as "Earlier: …", clamped to
 * the token budget. Exact and repeatable, not smart.
 */
export function heuristicMemorySummary(input: MemorySummaryInput): string {
  const namePart = input.name?.trim() ? `${input.name.trim()}. ` : "";
  const question = latestCustomerQuestion(input.messages);
  const recent =
    question !== ""
      ? `Recently asked: “${question}”.`
      : input.conversationSummary.trim() || "Returning customer.";
  const prior = input.priorSummary?.trim();
  const earlier = prior ? ` Earlier: ${prior}` : "";
  return clampMemory(`${namePart}${recent}${earlier}`);
}

/** The default MemorySummarizer: a thin async wrapper over heuristicMemorySummary. */
export const heuristicMemorySummarizer: MemorySummarizer = {
  summarize(input: MemorySummaryInput): Promise<string> {
    return Promise.resolve(heuristicMemorySummary(input));
  },
};

/**
 * Parse a model reply into a clamped summary, falling back to the deterministic
 * fold on an empty/garbage reply. Never throws.
 */
export function parseMemoryResult(rawText: string, fallback: string): string {
  const stripped = rawText
    .trim()
    .replace(/^```(?:\w+)?/i, "")
    .replace(/```$/, "")
    .trim();
  if (stripped === "") return clampMemory(fallback);
  return clampMemory(stripped);
}
