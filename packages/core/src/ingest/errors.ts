/**
 * Ingestion error taxonomy (SPEC §7.1).
 *
 * `permanent: true` marks failures that retrying can never fix — a scanned
 * PDF with no text layer, a document row with no source URL, a storage path
 * escaping UPLOADS_DIR. The pipeline marks the document `failed` with the
 * message as the admin-facing hint and does NOT rethrow, so the pg-boss job
 * succeeds instead of burning five retries on a hopeless input. Transient
 * failures (network flake, DB hiccup) also mark the document `failed` but ARE
 * rethrown so the queue's retry policy (§14.5) gets its chance.
 */
export class IngestError extends Error {
  readonly permanent: boolean;

  constructor(
    message: string,
    options: { permanent?: boolean; cause?: unknown } = {},
  ) {
    super(
      message,
      options.cause !== undefined ? { cause: options.cause } : undefined,
    );
    this.name = "IngestError";
    this.permanent = options.permanent ?? false;
  }
}
