/**
 * rephraseTeamAnswer — ONE focused model call (SPEC §11.1 / §11.4 escalation
 * relay). When a human teammate answers an ask_team question in the tenant's "AI
 * Agent Helpcenter" topic, the customer must not see the raw team text: this turns
 * that answer into an on-brand, customer-facing reply in the assistant's own voice
 * and the customer's own language.
 *
 * Groundedness (§16.1): the ONLY fact the model may use is the teammate's answer —
 * the system prompt forbids inventing prices, links, discounts, or promises the
 * answer does not contain. It rides the TENANT's own model key (like widget
 * traffic); a null key fails closed via the provider (ModelKeyMissingError), which
 * the best-effort webhook caller catches. Deterministic under the mock provider
 * (the per-call providerOptions seam), so it is unit-testable without a real key.
 *
 * It is intentionally small and self-contained (no tools, no retrieval, no history
 * — just the tenant's name + tone for voice), mirroring the classify pre-call's
 * single-generateText shape rather than the full runAgent loop.
 */
import { generateText } from "ai";
import type { SharedV2ProviderOptions } from "@ai-sdk/provider";
import { getModelProvider, type ModelHandle } from "./model/index";
import { modelRequestTimeoutMs, withModelTimeout, type AgentTenantView } from "./run";

export interface RephraseTeamAnswerInput {
  /** The tenant whose voice (name + tone) and model key the reply rides. */
  tenant: AgentTenantView;
  /** The question the agent asked the team — topic + language signal for the reply. */
  question: string;
  /** The teammate's answer — the ONLY fact the reply is allowed to state. */
  answer: string;
  /** Per-call provider options (the mock seam in tests); forwarded to the model. */
  providerOptions?: SharedV2ProviderOptions;
  /** Env override (tests); defaults to process.env. */
  env?: Record<string, string | undefined>;
}

/** Tenant reply tone (settings.tone), trimmed; the shared renderTenantBlock default otherwise. */
function readTone(settings: Record<string, unknown> | null | undefined): string {
  const raw = settings?.["tone"];
  if (typeof raw === "string" && raw.trim() !== "") return raw.trim();
  return "friendly and concise";
}

/** The allowlisted per-tenant model override (settings.model), if set. */
function readModelId(settings: Record<string, unknown> | null | undefined): string | undefined {
  const raw = settings?.["model"];
  return typeof raw === "string" && raw.trim() !== "" ? raw.trim() : undefined;
}

/** The on-brand, fact-locked system prompt for the relay. */
function buildRephraseSystem(name: string, tone: string): string {
  const shop = name.trim() || "this business";
  return [
    `You are the customer-support assistant for ${shop}.`,
    `A human teammate has just answered a customer's question for you. Relay that`,
    `answer to the customer in your own words.`,
    ``,
    `Rules:`,
    `- Use ONLY the teammate's answer as fact. Never add, invent, or assume anything`,
    `  it does not state — no prices, links, discounts, guarantees, or extra details.`,
    `- Reply in the SAME language as the customer's question.`,
    `- Tone: ${tone}.`,
    `- Be warm and concise. Output ONLY the message to the customer — no preamble,`,
    `  no quotation marks, and do not mention "the team" or that you asked anyone.`,
  ].join("\n");
}

/**
 * Rephrase a teammate's answer into an on-brand customer reply. Returns the
 * model's text; falls back to the raw team answer when the model returns nothing
 * usable, so the customer always receives the teammate's information. Throws only
 * on a hard provider failure (e.g. a missing tenant key or a model timeout) — the
 * best-effort caller catches it.
 */
export async function rephraseTeamAnswer(input: RephraseTeamAnswerInput): Promise<string> {
  const env = input.env ?? process.env;
  const answer = input.answer.trim();
  const mp = getModelProvider(env);
  const handle: ModelHandle = mp.resolveModel({
    tenantModel: readModelId(input.tenant.settings) ?? null,
    litellmKey: input.tenant.litellmKey ?? null,
  });
  const timeoutMs = modelRequestTimeoutMs(env);
  const system = buildRephraseSystem(input.tenant.name, readTone(input.tenant.settings));
  const userText = `Customer asked: ${input.question.trim()}\nTeammate's answer: ${answer}`;

  const { text } = await withModelTimeout(timeoutMs, (abortSignal) =>
    generateText({
      model: handle.model,
      system,
      messages: [{ role: "user", content: userText }],
      temperature: 0.3,
      abortSignal,
      ...(input.providerOptions ? { providerOptions: input.providerOptions } : {}),
    }),
  );
  const out = text.trim();
  return out !== "" ? out : answer;
}
