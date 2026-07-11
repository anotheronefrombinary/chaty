/**
 * Model provider — public entry (SPEC §1, §5.4, §16.7).
 *
 * One config knob (MODEL_PROVIDER), two providers, mirroring the embeddings
 * client. The run loop uses:
 *   const mp = getModelProvider();
 *   const handle = mp.resolveModel({ tenantModel: tenant.settings.model,
 *                                    litellmKey: tenant.litellmKey });   // tenant traffic
 *   streamText({ model: handle.model, ... });
 *   const internal = mp.internalModel();   // playground / rewrite / guards (§5.4, §14.2)
 *
 * Key routing invariant (§5.4): tenant traffic rides the tenant's virtual key;
 * a null key throws ModelKeyMissingError (fail closed) — it NEVER falls back to
 * the master key. Only internalModel() uses the master key.
 */
import { getModelEnvConfig, resolveModelId, type ModelEnvConfig } from "./config";
import { ModelConfigError, ModelKeyMissingError } from "./errors";
import { createLiteLLMModel } from "./litellm";
import { createMockModel } from "./mock";
import type { ModelHandle, ModelProviderName, ResolveModelInput } from "./types";

export interface ModelProvider {
  /** The configured provider name (MODEL_PROVIDER). */
  readonly name: ModelProviderName;
  /** Platform DEFAULT_MODEL — the resolveModel fallback. */
  readonly defaultModelId: string;
  /** Effective allowlist (DEFAULT_MODEL guaranteed present). */
  readonly allowlist: readonly string[];
  /**
   * Resolve a per-tenant model for TENANT traffic. Validates tenantModel against
   * the allowlist (unknown → DEFAULT_MODEL, §5.4). For the litellm provider a
   * non-null litellmKey is REQUIRED — a null/empty key throws
   * ModelKeyMissingError so the handler fails closed (never the master key).
   */
  resolveModel(input: ResolveModelInput): ModelHandle;
  /**
   * A model for INTERNAL/platform work (playground, query rewrite, guard
   * regenerations — §5.4/§14.2), which rides the LITELLM_MASTER_KEY, never a
   * tenant key. `modelId` (allowlisted) defaults to DEFAULT_MODEL.
   */
  internalModel(modelId?: string): ModelHandle;
}

function buildProvider(config: ModelEnvConfig, env: Record<string, string | undefined>): ModelProvider {
  return {
    name: config.provider,
    defaultModelId: config.defaultModelId,
    allowlist: config.allowlist,

    resolveModel(input: ResolveModelInput): ModelHandle {
      const modelId = resolveModelId(input.tenantModel, config);
      if (config.provider === "mock") {
        return { provider: "mock", modelId, model: createMockModel({ modelId, env }) };
      }
      const key = input.litellmKey?.trim();
      if (!key) throw new ModelKeyMissingError(modelId);
      if (!config.baseUrl) {
        throw new ModelConfigError("MODEL_PROVIDER=litellm requires LITELLM_BASE_URL");
      }
      return {
        provider: "litellm",
        modelId,
        model: createLiteLLMModel({ baseUrl: config.baseUrl, apiKey: key, modelId }),
      };
    },

    internalModel(modelId?: string): ModelHandle {
      const id =
        modelId && config.allowlist.includes(modelId) ? modelId : config.defaultModelId;
      if (config.provider === "mock") {
        return { provider: "mock", modelId: id, model: createMockModel({ modelId: id, env }) };
      }
      if (!config.baseUrl) {
        throw new ModelConfigError("MODEL_PROVIDER=litellm requires LITELLM_BASE_URL");
      }
      if (!config.masterKey) {
        throw new ModelConfigError(
          "internal/playground model (MODEL_PROVIDER=litellm) requires LITELLM_MASTER_KEY",
        );
      }
      return {
        provider: "litellm",
        modelId: id,
        model: createLiteLLMModel({
          baseUrl: config.baseUrl,
          apiKey: config.masterKey,
          modelId: id,
          name: "litellm-internal",
        }),
      };
    },
  };
}

/**
 * Build the configured model provider. Cheap to call per unit of work (no
 * connections opened here). Throws ModelConfigError on invalid env.
 * @param env injectable for tests; defaults to process.env.
 */
export function getModelProvider(
  env: Record<string, string | undefined> = process.env,
): ModelProvider {
  return buildProvider(getModelEnvConfig(env), env);
}

/**
 * Convenience: resolve a tenant model in one call (§4 handler shape
 * `resolveModel(tenant)`). Equivalent to
 * `getModelProvider(env).resolveModel(input)`.
 */
export function resolveModel(
  input: ResolveModelInput,
  env: Record<string, string | undefined> = process.env,
): ModelHandle {
  return getModelProvider(env).resolveModel(input);
}

/** Convenience: the internal/platform model (master key). */
export function internalModel(
  modelId?: string,
  env: Record<string, string | undefined> = process.env,
): ModelHandle {
  return getModelProvider(env).internalModel(modelId);
}

// ---- Re-exports (the model layer's public surface) ------------------------
export type { ModelHandle, ModelProviderName, ResolveModelInput, AgentLanguageModel } from "./types";
export { ModelConfigError, ModelKeyMissingError, ModelTimeoutError } from "./errors";
export {
  getModelEnvConfig,
  resolveModelId,
  parseAllowlist,
  type ModelEnvConfig,
} from "./config";
export { createLiteLLMModel, litellmV1BaseUrl, type LiteLLMModelOptions } from "./litellm";
export {
  createMockModel,
  MOCK_PLANS,
  type MockPlan,
  type MockPlanConfig,
  type MockModelOptions,
} from "./mock";
export {
  provisionTenantKey,
  ensureTenantKey,
  DEFAULT_KEY_BUDGET_USD,
  type ProvisionKeyOptions,
  type EnsureKeyOptions,
} from "./provisioning";
