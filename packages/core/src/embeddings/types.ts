/**
 * Embedding client contract — SPEC §7.1.
 *
 * One model platform-wide, recorded in config; switching later means re-embedding
 * every tenant (the §17.1 re-embed migration exists for that). Providers:
 *  - "litellm": OpenAI-compatible POST {LITELLM_BASE_URL}/v1/embeddings with
 *    LITELLM_MASTER_KEY — production path once a provider API key is configured.
 *  - "fake": deterministic hash-based vectors — dev/tests ONLY. Makes ingestion and
 *    the vector arm runnable without a provider key; retrieval quality is meaningless
 *    under it (the FTS arm still behaves). Guarded: refuses to run in production.
 *
 * dims MUST equal EMBEDDING_DIMS from @chaty/db — the vector(N) column is frozen
 * per migration, not per call.
 */
export interface EmbeddingClient {
  readonly provider: "litellm" | "fake";
  readonly model: string;
  readonly dims: number;
  /** Batched; implementations chunk to provider limits and preserve order. */
  embedBatch(texts: string[]): Promise<number[][]>;
}
