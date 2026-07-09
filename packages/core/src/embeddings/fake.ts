/**
 * "fake" embedding provider — deterministic hash-seeded vectors (SPEC §7.1,
 * types.ts contract). Dev/tests ONLY: it makes ingestion and the §7.2 vector
 * arm runnable without a provider key, but retrieval quality under it is
 * meaningless (the FTS arm still behaves).
 *
 * Determinism matters: identical text ⇒ identical vector, so the per-chunk
 * content_hash skip logic ("unchanged hashes are skipped on re-sync") stays
 * meaningful — a re-embedded unchanged chunk produces a byte-identical row.
 *
 * Production belt: refuses to construct when NODE_ENV === "production" unless
 * ALLOW_FAKE_EMBEDDINGS=1 is set explicitly. That escape hatch exists for the
 * pre-provider-key deploy window ONLY (this box has no LiteLLM provider key
 * yet); unset it the moment the real key lands, or production tenants get
 * garbage retrieval with no error anywhere.
 */
import { createHash } from "node:crypto";
import { EMBEDDING_DIMS } from "@chaty/db";
import type { EmbeddingClient } from "./types";
import { EmbeddingsConfigError } from "./errors";

export interface FakeEmbeddingOptions {
  /** Recorded on the client for config parity; vectors ignore it. */
  model?: string;
  /** Env source (default process.env) — injectable for tests. */
  env?: Record<string, string | undefined>;
}

/** sfc32 PRNG — small, fast, decent distribution; returns floats in [0, 1). */
function sfc32(a: number, b: number, c: number, d: number): () => number {
  return () => {
    a >>>= 0;
    b >>>= 0;
    c >>>= 0;
    d >>>= 0;
    let t = (a + b) | 0;
    a = b ^ (b >>> 9);
    b = (c + (c << 3)) | 0;
    c = (c << 21) | (c >>> 11);
    d = (d + 1) | 0;
    t = (t + d) | 0;
    c = (c + t) | 0;
    return (t >>> 0) / 4294967296;
  };
}

/** Deterministic unit-norm vector: sha256(text) seeds the PRNG. */
export function fakeVector(text: string, dims: number = EMBEDDING_DIMS): number[] {
  const digest = createHash("sha256").update(text, "utf8").digest();
  const rand = sfc32(
    digest.readUInt32LE(0),
    digest.readUInt32LE(4),
    digest.readUInt32LE(8),
    digest.readUInt32LE(12),
  );
  // Warm-up mixes the seed words so nearby hashes don't correlate early values.
  for (let i = 0; i < 8; i++) rand();

  const vec = new Array<number>(dims);
  let sumSquares = 0;
  for (let i = 0; i < dims; i++) {
    const value = rand() * 2 - 1;
    vec[i] = value;
    sumSquares += value * value;
  }
  // sumSquares === 0 is unreachable in practice (dims independent uniform
  // draws); guard anyway so a division by zero can never produce NaNs.
  const norm = Math.sqrt(sumSquares) || 1;
  for (let i = 0; i < dims; i++) vec[i] = (vec[i] as number) / norm;
  return vec;
}

export function createFakeEmbeddingClient(options: FakeEmbeddingOptions = {}): EmbeddingClient {
  const env = options.env ?? process.env;
  if (env["NODE_ENV"] === "production" && env["ALLOW_FAKE_EMBEDDINGS"] !== "1") {
    throw new EmbeddingsConfigError(
      "EMBEDDINGS_PROVIDER=fake in production: fake embeddings are deterministic " +
        "hash noise — retrieval would silently return garbage. Configure the litellm " +
        "provider, or (pre-provider-key deploys only) set ALLOW_FAKE_EMBEDDINGS=1 explicitly.",
    );
  }
  return {
    provider: "fake",
    model: options.model ?? "fake-embeddings",
    dims: EMBEDDING_DIMS,
    embedBatch(texts: string[]): Promise<number[][]> {
      return Promise.resolve(texts.map((text) => fakeVector(text)));
    },
  };
}
