/**
 * Embedding client error types (SPEC §7.1 step 3).
 *
 * All of these fail loudly by design: a wrong-dims vector silently written to
 * chunks.embedding would poison retrieval for a whole tenant, and a
 * misconfigured provider must stop ingestion, not degrade it.
 */

/** Bad or missing EMBEDDINGS_* / LITELLM_* configuration. */
export class EmbeddingsConfigError extends Error {
  override readonly name = "EmbeddingsConfigError";
}

/**
 * The provider returned vectors whose length !== EMBEDDING_DIMS. The
 * chunks.embedding column is vector(EMBEDDING_DIMS) — frozen per migration
 * (§17.1 re-embed is the only sanctioned way to change it) — so this is never
 * recoverable at the call site and is never retried.
 */
export class EmbeddingDimsMismatchError extends Error {
  override readonly name = "EmbeddingDimsMismatchError";
  readonly expected: number;
  readonly actual: number;

  constructor(expected: number, actual: number, model: string) {
    super(
      `embedding dims mismatch: model "${model}" returned ${actual} dims but the ` +
        `chunks.embedding column is frozen at vector(${expected}) (EMBEDDING_DIMS). ` +
        `Fix EMBEDDINGS_MODEL or run the §17.1 re-embed migration — do NOT write these vectors.`,
    );
    this.expected = expected;
    this.actual = actual;
  }
}

/** HTTP/network/response-shape failure talking to the embeddings endpoint. */
export class EmbeddingsRequestError extends Error {
  override readonly name = "EmbeddingsRequestError";
  /** HTTP status of the final failed attempt; undefined for network/timeout/parse failures. */
  readonly status: number | undefined;
  /** Total attempts made (1 = no retries happened). */
  readonly attempts: number;

  constructor(
    message: string,
    options: { status?: number | undefined; attempts: number; cause?: unknown },
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.status = options.status;
    this.attempts = options.attempts;
  }
}
