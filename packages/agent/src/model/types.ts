/**
 * Model provider contract — SPEC §1, §16.7.
 *
 * Mirrors the embeddings pattern: one config knob, two providers.
 *  - "litellm": chat completions through the self-hosted LiteLLM proxy
 *    (OpenAI-compatible) using the tenant's virtual key (§5.4). Production path
 *    once a provider API key is configured in the LiteLLM container.
 *  - "mock": a deterministic, SCRIPTED LanguageModelV2 — dev/tests ONLY. Lets the
 *    whole agent loop (tool calls, groundedness guards, credit reservation,
 *    playground, trap suite) run and be asserted with zero LLM cost or key.
 *    Its "intelligence" is a rule table over the incoming messages/tools, not a
 *    model — retrieval/answer quality under it is meaningless, but tool-call
 *    plumbing and guard behavior are exact and repeatable. Refuses to run in
 *    production unless ALLOW_MOCK_MODEL=1 (the documented pre-provider-key belt,
 *    same shape as ALLOW_FAKE_EMBEDDINGS).
 *
 * Temperature ≤ 0.3 (0 for tool-argument generation), structured tool args — §16.7.
 */
import type {
  LanguageModelV2,
  LanguageModelV3,
  LanguageModelV4,
} from "@ai-sdk/provider";

export type ModelProviderName = "litellm" | "mock";

/**
 * The concrete model objects the agent hands to the AI SDK.
 *
 * `ai`@7's `streamText`/`generateText` accept
 * `LanguageModel = string | LanguageModelV2 | V3 | V4` and dispatch on each
 * model's `specificationVersion`. The two providers we build deliberately emit
 * DIFFERENT spec versions, and both are valid `LanguageModel`s:
 *  - the deterministic `mock` (mock.ts) implements the hand-written V2 interface
 *    (§16.7 — V2's smaller surface is the pragmatic choice for a scripted model);
 *  - `@ai-sdk/openai-compatible@3` (litellm.ts) emits a V4 model.
 * So `ModelHandle.model` is the V2|V3|V4 union — never the bare-`string` arm, as
 * a handle always carries a real model object. Consumers only pass `.model` to
 * streamText/generateText; they never call doGenerate/doStream directly, so the
 * union is transparent to them.
 */
export type AgentLanguageModel =
  | LanguageModelV2
  | LanguageModelV3
  | LanguageModelV4;

export interface ModelHandle {
  readonly provider: ModelProviderName;
  readonly modelId: string;
  /** The AI SDK LanguageModel to pass to streamText/generateText. */
  readonly model: AgentLanguageModel;
}

/** Per-tenant model resolution: allowlisted id or the platform default (§5.4). */
export interface ResolveModelInput {
  /** tenant.settings.model — validated against the allowlist; ignored if unknown. */
  tenantModel?: string | null;
  /** tenant.litellm_key — REQUIRED for the litellm provider; null fails closed. */
  litellmKey?: string | null;
}
