/**
 * "litellm" model provider — the production chat path (SPEC §1, §5.4, §16.7).
 *
 * Thin wrapper over @ai-sdk/openai-compatible: LiteLLM exposes an
 * OpenAI-compatible surface, so `createOpenAICompatible` pointed at
 * `${LITELLM_BASE_URL}/v1` gives us a LanguageModel for any model id the proxy
 * routes. Auth is a per-CALL apiKey:
 *   - tenant traffic  → the tenant's virtual key (tenant.litellm_key, §5.4);
 *   - internal/playground → the LITELLM_MASTER_KEY (never tenant traffic).
 * The caller (index.ts resolveModel / internalModel) picks which. This module
 * takes whatever key it is handed and never reaches for env itself.
 *
 * NOTE ON THE SPEC VERSION: @ai-sdk/openai-compatible@3 emits a
 * `LanguageModelV4`. `ai`@7's streamText accepts V2|V3|V4, so this is fine; see
 * `AgentLanguageModel` in types.ts for why ModelHandle.model is the union.
 */
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { FetchFunction } from "@ai-sdk/provider-utils";
import type { AgentLanguageModel } from "./types";

export interface LiteLLMModelOptions {
  /** LITELLM_BASE_URL — proxy base, no trailing path (e.g. http://127.0.0.1:4000). */
  baseUrl: string;
  /**
   * Auth key sent as `Authorization: Bearer <apiKey>`. The tenant virtual key
   * for tenant traffic, or LITELLM_MASTER_KEY for internal/playground — the
   * caller decides; this module never substitutes one for the other.
   */
  apiKey: string;
  /** Allowlisted model id to route (already resolved by resolveModel). */
  modelId: string;
  /** Provider name for logging/telemetry. Defaults to "litellm". */
  name?: string;
  /** Extra static headers (e.g. a routing hint). Optional. */
  headers?: Record<string, string>;
  /** Test seam — inject a fetch stand-in. Production callers omit this. */
  fetch?: FetchFunction;
}

/** Normalize the base URL to the OpenAI-compatible `/v1` root the proxy serves. */
export function litellmV1BaseUrl(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/v1`;
}

/**
 * Build a LanguageModel for `modelId` against the LiteLLM proxy. Returns the
 * AgentLanguageModel union (openai-compatible@3 emits a V4 model); streamText
 * accepts it directly.
 */
export function createLiteLLMModel(
  options: LiteLLMModelOptions,
): AgentLanguageModel {
  const provider = createOpenAICompatible({
    name: options.name ?? "litellm",
    baseURL: litellmV1BaseUrl(options.baseUrl),
    apiKey: options.apiKey,
    ...(options.headers ? { headers: options.headers } : {}),
    ...(options.fetch ? { fetch: options.fetch } : {}),
  });
  return provider.languageModel(options.modelId);
}
