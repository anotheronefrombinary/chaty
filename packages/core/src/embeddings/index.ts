/**
 * @chaty/core/embeddings — the one embedding client (SPEC §7.1 step 3 /
 * types.ts contract). One model platform-wide; dims are frozen at
 * EMBEDDING_DIMS (@chaty/db) and asserted on every provider response.
 *
 * Configuration (all read from env at call time — no module-load caching):
 *   EMBEDDINGS_PROVIDER    "litellm" | "fake" (required)
 *   EMBEDDINGS_MODEL       model name recorded platform-wide (required)
 *   LITELLM_BASE_URL       required for litellm — proxy base, no trailing path
 *   LITELLM_MASTER_KEY     required for litellm — sent as Bearer auth
 *   ALLOW_FAKE_EMBEDDINGS  "1" permits provider=fake under NODE_ENV=production.
 *                          Belt for the pre-provider-key deploy window ONLY
 *                          (this box has no LLM provider key yet): without it,
 *                          fake vectors in production would silently gut
 *                          retrieval. Remove it the moment the real key lands.
 */
import { z } from "zod";
import type { EmbeddingClient } from "./types";
import { EmbeddingsConfigError } from "./errors";
import { createFakeEmbeddingClient } from "./fake";
import { createLiteLLMEmbeddingClient } from "./litellm";

export type { EmbeddingClient } from "./types";
export {
  EmbeddingsConfigError,
  EmbeddingDimsMismatchError,
  EmbeddingsRequestError,
} from "./errors";
export { toVec } from "./vec";
export { estimateTokens } from "./tokens";
export { createFakeEmbeddingClient, fakeVector, type FakeEmbeddingOptions } from "./fake";
export {
  createLiteLLMEmbeddingClient,
  MAX_BATCH_TEXTS,
  MAX_BATCH_TOKENS,
  type LiteLLMEmbeddingOptions,
} from "./litellm";

const envSchema = z.object({
  EMBEDDINGS_PROVIDER: z.enum(["litellm", "fake"]),
  EMBEDDINGS_MODEL: z.string().trim().min(1),
  LITELLM_BASE_URL: z.url().optional(),
  LITELLM_MASTER_KEY: z.string().trim().min(1).optional(),
});

/**
 * Build the configured embedding client. Cheap to call per unit of work (no
 * connections are opened; the tokenizer is a module-level lazy singleton).
 *
 * @param env injectable for tests; defaults to process.env.
 */
export function getEmbeddingClient(
  env: Record<string, string | undefined> = process.env,
): EmbeddingClient {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    throw new EmbeddingsConfigError(
      `invalid embeddings configuration: ${z.prettifyError(parsed.error)}`,
    );
  }
  const config = parsed.data;

  if (config.EMBEDDINGS_PROVIDER === "fake") {
    // createFakeEmbeddingClient enforces the NODE_ENV=production /
    // ALLOW_FAKE_EMBEDDINGS=1 belt (see fake.ts).
    return createFakeEmbeddingClient({ model: config.EMBEDDINGS_MODEL, env });
  }

  if (config.LITELLM_BASE_URL === undefined || config.LITELLM_MASTER_KEY === undefined) {
    throw new EmbeddingsConfigError(
      "EMBEDDINGS_PROVIDER=litellm requires LITELLM_BASE_URL and LITELLM_MASTER_KEY",
    );
  }
  return createLiteLLMEmbeddingClient({
    baseUrl: config.LITELLM_BASE_URL,
    masterKey: config.LITELLM_MASTER_KEY,
    model: config.EMBEDDINGS_MODEL,
  });
}
