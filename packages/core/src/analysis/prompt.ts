/**
 * The cheap-model analysis prompt + response parsing (SPEC §11.4).
 *
 * Pure and model-agnostic on purpose: @chaty/core cannot import @chaty/agent
 * (that would be a core→agent circular dependency — agent already depends on
 * core), so the worker owns the actual `generateText` call but reuses THIS
 * module for the system prompt, the transcript rendering, and the strict
 * JSON parse. Keeping the parse here means the "unknown intent → other",
 * "garbage → heuristic fallback" behavior is defined and unit-tested where the
 * domain lives.
 */
import { z } from "zod";
import {
  ANALYSIS_INTENTS,
  ANALYSIS_MAX_MESSAGES,
  ANALYSIS_SENTIMENTS,
  type AnalysisFields,
  type AnalysisMessage,
} from "./types";

/**
 * The system prompt for the idle-analysis call. Deliberately asks for ONLY the
 * subjective fields — products are derived from the real catalog in code
 * (§16 truth boundary), never trusted from the model. Temperature 0 at the call
 * site keeps the label stable.
 */
export const ANALYSIS_SYSTEM =
  "You analyze a finished customer-support chat transcript for a shop's owner dashboard. " +
  "Respond with ONLY a compact JSON object and no prose, no code fences:\n" +
  '{"summary": string, "intent": string, "sentiment": string}\n' +
  "summary: one or two sentences on what the customer wanted and how it went. " +
  `intent: EXACTLY one of ${ANALYSIS_INTENTS.join(", ")}. ` +
  `sentiment: EXACTLY one of ${ANALYSIS_SENTIMENTS.join(", ")} — the customer's overall mood. ` +
  "Base everything strictly on the transcript; do not invent facts, prices, or product names.";

/** Render the transcript (last N turns) as role-prefixed lines for the model. */
export function buildTranscript(messages: AnalysisMessage[]): string {
  return messages
    .slice(-ANALYSIS_MAX_MESSAGES)
    .map((m) => `${m.role === "assistant" ? "Assistant" : "Customer"}: ${m.content}`)
    .join("\n");
}

const rawSchema = z.object({
  summary: z.string().optional(),
  intent: z.string().optional(),
  sentiment: z.string().optional(),
});

/** Strip an optional ```json fence the model may wrap the object in. */
function stripFence(text: string): string {
  return text
    .trim()
    .replace(/^```(?:json)?/i, "")
    .replace(/```$/, "")
    .trim();
}

/**
 * Parse the model's reply into validated AnalysisFields, coercing to the closed
 * vocabularies and filling any missing/invalid field from `fallback` (the
 * deterministic heuristic result). Never throws — a totally unparseable reply
 * returns `fallback` verbatim.
 */
export function parseAnalysisResult(rawText: string, fallback: AnalysisFields): AnalysisFields {
  let parsed: z.infer<typeof rawSchema>;
  try {
    const json: unknown = JSON.parse(stripFence(rawText));
    const result = rawSchema.safeParse(json);
    if (!result.success) return fallback;
    parsed = result.data;
  } catch {
    return fallback;
  }

  const intent =
    parsed.intent && (ANALYSIS_INTENTS as readonly string[]).includes(parsed.intent.trim())
      ? (parsed.intent.trim() as AnalysisFields["intent"])
      : fallback.intent;

  const sentiment =
    parsed.sentiment &&
    (ANALYSIS_SENTIMENTS as readonly string[]).includes(parsed.sentiment.trim())
      ? (parsed.sentiment.trim() as AnalysisFields["sentiment"])
      : fallback.sentiment;

  const summary =
    typeof parsed.summary === "string" && parsed.summary.trim() !== ""
      ? parsed.summary.trim().slice(0, 500)
      : fallback.summary;

  return { summary, intent, sentiment };
}
