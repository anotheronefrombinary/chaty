/**
 * "litellm" embedding provider — the production path (SPEC §7.1 step 3).
 *
 * Plain fetch POST {LITELLM_BASE_URL}/v1/embeddings, OpenAI-compatible wire
 * format: request {model, input: string[]}, response {data: [{index,
 * embedding}]}. No SDK — the surface is one endpoint and the LiteLLM proxy
 * keeps it OpenAI-shaped regardless of the upstream provider.
 *
 * Guarantees:
 *  - inputs are re-batched to ≤ MAX_BATCH_TEXTS texts AND ≤ MAX_BATCH_TOKENS
 *    estimated tokens per request (js-tiktoken cl100k estimate); a single
 *    text over the token budget is sent alone rather than dropped;
 *  - output order matches input order exactly (batches run sequentially,
 *    rows re-slotted by the response `index` field — never array position);
 *  - 429/5xx/network/timeout → numRetries retries with exponential backoff
 *    (Retry-After honored when numeric); other 4xx fail immediately;
 *  - every vector's length is asserted === dims (EMBEDDING_DIMS) — a
 *    mismatch throws EmbeddingDimsMismatchError and is never retried,
 *    because the chunks.embedding column is frozen per migration.
 */
import { z } from "zod";
import { EMBEDDING_DIMS } from "@chaty/db";
import type { EmbeddingClient } from "./types";
import { EmbeddingDimsMismatchError, EmbeddingsRequestError } from "./errors";
import { estimateTokens } from "./tokens";

/** OpenAI /v1/embeddings hard-caps input arrays well above this; 96 keeps
 * individual requests small enough to finish inside the 30s timeout. */
export const MAX_BATCH_TEXTS = 96;
/** Stays under the text-embedding-3-* 8191-token per-input limit ballpark and
 * keeps request bodies bounded; estimate, so leave headroom. */
export const MAX_BATCH_TOKENS = 8_000;
export const DEFAULT_NUM_RETRIES = 3;
export const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_RETRY_BASE_DELAY_MS = 500;
const MAX_RETRY_DELAY_MS = 10_000;

export interface LiteLLMEmbeddingOptions {
  baseUrl: string;
  masterKey: string;
  model: string;
  /** Test seams — production callers should not override these. */
  maxBatchTexts?: number;
  maxBatchTokens?: number;
  numRetries?: number;
  timeoutMs?: number;
  retryBaseDelayMs?: number;
}

const responseSchema = z.object({
  data: z
    .array(
      z.object({
        index: z.number().int().min(0),
        embedding: z.array(z.number()),
      }),
    )
    .min(1),
});

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function truncate(text: string, max = 300): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** Numeric Retry-After header (seconds) → ms, clamped; HTTP-date form ignored. */
function parseRetryAfter(header: string | null): number | undefined {
  if (header === null) return undefined;
  const seconds = Number(header);
  if (!Number.isFinite(seconds) || seconds < 0) return undefined;
  return Math.min(seconds * 1000, MAX_RETRY_DELAY_MS);
}

/** Greedy split preserving order; an over-budget single text gets its own batch. */
function planBatches(texts: string[], maxTexts: number, maxTokens: number): string[][] {
  const batches: string[][] = [];
  let current: string[] = [];
  let currentTokens = 0;
  for (const text of texts) {
    const tokens = estimateTokens(text);
    if (current.length > 0 && (current.length >= maxTexts || currentTokens + tokens > maxTokens)) {
      batches.push(current);
      current = [];
      currentTokens = 0;
    }
    current.push(text);
    currentTokens += tokens;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

export function createLiteLLMEmbeddingClient(options: LiteLLMEmbeddingOptions): EmbeddingClient {
  const endpoint = `${options.baseUrl.replace(/\/+$/, "")}/v1/embeddings`;
  const model = options.model;
  const masterKey = options.masterKey;
  const maxBatchTexts = options.maxBatchTexts ?? MAX_BATCH_TEXTS;
  const maxBatchTokens = options.maxBatchTokens ?? MAX_BATCH_TOKENS;
  const numRetries = options.numRetries ?? DEFAULT_NUM_RETRIES;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const retryBaseDelayMs = options.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS;
  const dims = EMBEDDING_DIMS;

  function backoffDelay(attempt: number): number {
    // Exponential with up-to-25% jitter so parallel workers don't thundering-herd.
    const base = retryBaseDelayMs * 2 ** attempt;
    return Math.min(base + Math.random() * base * 0.25, MAX_RETRY_DELAY_MS);
  }

  /** One POST with retry-on-429/5xx/network/timeout. Resolves to the raw JSON body. */
  async function requestJson(input: string[]): Promise<unknown> {
    const body = JSON.stringify({ model, input });
    for (let attempt = 0; ; attempt++) {
      const attempts = attempt + 1;
      let res: Response;
      try {
        res = await fetch(endpoint, {
          method: "POST",
          headers: {
            authorization: `Bearer ${masterKey}`,
            "content-type": "application/json",
          },
          body,
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (cause) {
        // Network failure or AbortSignal timeout — retryable.
        if (attempt >= numRetries) {
          throw new EmbeddingsRequestError(
            `embeddings request to ${endpoint} failed after ${attempts} attempt(s): ` +
              `${cause instanceof Error ? cause.message : String(cause)}`,
            { attempts, cause },
          );
        }
        await sleep(backoffDelay(attempt));
        continue;
      }

      if (res.ok) {
        try {
          return await res.json();
        } catch (cause) {
          throw new EmbeddingsRequestError(
            `embeddings response from ${endpoint} was not valid JSON`,
            { status: res.status, attempts, cause },
          );
        }
      }

      const errorBody = await res.text().catch(() => "");
      const retryable = res.status === 429 || res.status >= 500;
      if (!retryable || attempt >= numRetries) {
        throw new EmbeddingsRequestError(
          `embeddings request to ${endpoint} failed with status ${res.status} ` +
            `after ${attempts} attempt(s): ${truncate(errorBody)}`,
          { status: res.status, attempts },
        );
      }
      await sleep(parseRetryAfter(res.headers.get("retry-after")) ?? backoffDelay(attempt));
    }
  }

  /** Validate shape, assert dims, re-slot by `index` to preserve input order. */
  function parseVectors(json: unknown, expectedCount: number): number[][] {
    const parsed = responseSchema.safeParse(json);
    if (!parsed.success) {
      throw new EmbeddingsRequestError(
        `embeddings response from ${endpoint} is malformed: ${z.prettifyError(parsed.error)}`,
        { attempts: 1 },
      );
    }
    if (parsed.data.data.length !== expectedCount) {
      throw new EmbeddingsRequestError(
        `embeddings response has ${parsed.data.data.length} row(s) for ${expectedCount} input(s)`,
        { attempts: 1 },
      );
    }
    const slots = new Array<number[] | undefined>(expectedCount).fill(undefined);
    for (const row of parsed.data.data) {
      if (row.index >= expectedCount || slots[row.index] !== undefined) {
        throw new EmbeddingsRequestError(
          `embeddings response has out-of-range or duplicate index ${row.index}`,
          { attempts: 1 },
        );
      }
      if (row.embedding.length !== dims) {
        throw new EmbeddingDimsMismatchError(dims, row.embedding.length, model);
      }
      slots[row.index] = row.embedding;
    }
    // expectedCount rows, unique in-range indexes ⇒ no holes; TS can't see that.
    return slots as number[][];
  }

  return {
    provider: "litellm",
    model,
    dims,
    async embedBatch(texts: string[]): Promise<number[][]> {
      if (texts.length === 0) return [];
      const empty = texts.findIndex((t) => t.trim() === "");
      if (empty !== -1) {
        // Providers 400 the whole batch on empty inputs; fail with the culprit
        // instead (the chunker should never emit these).
        throw new EmbeddingsRequestError(`embeddings input ${empty} is empty/whitespace-only`, {
          attempts: 1,
        });
      }
      const out: number[][] = [];
      // Sequential on purpose: bounded provider load, and rate-limit backoff
      // would fight itself across parallel in-flight batches.
      for (const batch of planBatches(texts, maxBatchTexts, maxBatchTokens)) {
        out.push(...parseVectors(await requestJson(batch), batch.length));
      }
      return out;
    },
  };
}
