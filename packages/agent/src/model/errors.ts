/**
 * Model-provider error types (SPEC §5.4, §16.7).
 *
 * These fail loudly / fail CLOSED by design: a misconfigured provider must stop
 * the agent, and a tenant call with no virtual key must NEVER silently fall back
 * to the LiteLLM master key (§5.4). Mirrors the shape of
 * @chaty/core/embeddings' error family.
 */

/** Bad or missing MODEL_* / LITELLM_* configuration (env parse failures, etc.). */
export class ModelConfigError extends Error {
  override readonly name = "ModelConfigError";
}

/**
 * A tenant reply was requested for the litellm provider but the tenant has no
 * `litellm_key` (§5.4). The handler MUST fail closed here — tenant traffic never
 * rides the uncapped master key. Distinct type so the chat handler can catch it
 * and degrade gracefully instead of 500-ing (or, worse, leaking the master key).
 */
export class ModelKeyMissingError extends Error {
  override readonly name = "ModelKeyMissingError";
  /** The model id that would have been called. */
  readonly modelId: string;

  constructor(modelId: string) {
    super(
      `no LiteLLM virtual key for this tenant (model ${JSON.stringify(modelId)}): ` +
        `the agent fails closed rather than send tenant traffic on the LiteLLM ` +
        `master key (SPEC §5.4). Provision the tenant key (ensureTenantKey) before ` +
        `serving replies.`,
    );
    this.modelId = modelId;
  }
}
